// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import { attachmentMaxBytes, createId, ThreadIdSchema } from "@opensteer/core";
import { HostTransportError } from "@opensteer/client/connections";
import {
  HostClientRequestError,
  hostMessageOutbox,
  managerFirstMessage,
  managerStart,
  managerWords,
  taskList,
  type HostSnapshot,
  type MessageEntry,
  type RunEntry,
  type TranscriptEntry,
} from "@opensteer/client/host";
import { composerField, composerText } from "../composer-editor.test-support.js";
import {
  click,
  client,
  deferred,
  element,
  goTo,
  history,
  mount,
  until,
  watchStarts,
  write,
} from "./workspace.interaction.test-support.js";

const offer = () => document.querySelector<HTMLElement>('[data-motion-key="manager:set-up"]');
const page = () => document.body.textContent ?? "";

const own = "thr_00000000-0000-4000-8000-000000000004";
const other = "thr_00000000-0000-4000-8000-000000000003";
const thread = (id: string) => client.getSnapshot().threads.find((item) => item.id === id)!;
const row = (id: string) => element<HTMLElement>(`.side-task[data-thread-id="${id}"]`);

/** Makes one of the mock's tasks someone the person texts. */
async function text(threadId: string, name: string) {
  await act(async () => {
    await client.dispatch({
      type: "thread.chat.set",
      threadId,
      chat: true,
      idempotencyKey: `chat:${threadId}`,
    });
    await client.renameThread(threadId, name);
  });
}

const choice = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(".picker__row")].find(
    (button) => button.textContent === label,
  );
const dialog = () => document.querySelector<HTMLElement>('[aria-labelledby^="task-done"]');
const answer = (label: string) =>
  [...dialog()!.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent === label,
  )!;

/*
 * What can go wrong: a manager is offered to someone who has one or doesn't want it suggested, or
 * asked of a Home that can't have one; it starts as an ordinary task, or somewhere else than the
 * main computer's manager folder; what it is sent isn't what the person sees, or says twice what it
 * starts; its own work is shown as if said to the person, or what it sent them is not; it scrolls
 * away with the tasks; one press ends it; its end brings the offer back; the whole of what it did
 * can't be seen, or a link to something in it shows nothing; Back, or the time it takes to send,
 * leaves the way open to a second one.
 */
it("offers a manager, and one Send starts it as a chat in its own folder", async () => {
  await mount("/");
  expect(offer()?.textContent).toContain(managerWords.sayHi);
  // What the app asks for is all this is about, so the Home never answers.
  const started = watchStarts(() => new Promise<never>(() => undefined));
  await click(offer()!.querySelector(".side-task__main")!);
  await until("The setup page never opened", () =>
    expect(element(".hero__title").textContent).toBe(managerWords.name),
  );
  await until("The first words never stood in the composer", () =>
    expect(composerText(composerField(document.body))).toBe(managerWords.hello),
  );
  expect(element(".tasks-home__hero .contact-avatar").textContent).toBe("P");
  // Where it runs and which group it is in are no choices.
  expect(document.querySelector(".task-place__line")).toBeNull();
  expect(offer()?.querySelector("button")?.getAttribute("aria-current")).toBe("page");
  const send = () => element<HTMLButtonElement>(`button[aria-label="${managerWords.start}"]`);
  await until("Send never became ready", () => {
    expect(send().disabled).toBe(false);
    expect(send().getAttribute("aria-disabled")).not.toBe("true");
  });
  await click(send());
  await until("Send never asked for one", () => expect(started).toHaveBeenCalledOnce());
  const { environments, harnesses } = client.getSnapshot();
  const [command] = started.mock.calls[0]!;
  expect(command).toMatchObject({
    ...managerStart,
    content: [{ type: "text", text: managerWords.hello }],
  });
  // No computer named is the main one.
  expect(command).not.toHaveProperty("environmentId");
  const on = harnesses.find(({ id }) => id === command.execution?.harnessInstanceId);
  expect(environments.find(({ id }) => id === on?.environmentId)?.kind).toBe("main");
  expect(started.mock.calls[0]![0].groupId).toBeUndefined();
  // Until the Home answers it stands for the one on its way, and offers no other.
  expect(offer()?.textContent).toContain(managerWords.sending);
  await act(async () => void goTo!("/"));
  await until("The new task never opened", () =>
    expect(element(".hero__title").textContent).not.toBe(managerWords.name),
  );
  // It leads to what was sent, on the page it was set up on, which has no first words to send again.
  await click(offer()!.querySelector("button")!);
  await until("The setup page never opened", () =>
    expect(element(".hero__title").textContent).toBe(managerWords.name),
  );
  expect(element(".tasks-home__starts").textContent).toContain(managerWords.hello);
  expect(composerText(composerField(document.body))).toBe("");
});

it("takes what is written while the first is on its way to the chat it makes, and starts no other", async () => {
  await mount("/");
  const home = deferred<void>();
  const make = client.dispatch.bind(client);
  const started = watchStarts(async () => {
    await home.promise;
    return (await make(started.mock.calls[0]![0])) as never;
  });
  await setUp();
  await readyToSend();
  await click(sendButton());
  await until("It was never asked for", () => expect(started).toHaveBeenCalledOnce());
  // Its chat is open by now. Where it was set up still starts no other.
  await until("The chat never opened", () => expect(history.at(-1)!.path).toMatch(/^\/tasks\//u));
  await act(async () => void goTo!("/?draft=manager"));
  await until("The setup page never opened", () => expect(history.at(-1)!.path).toBe("/"));
  await until("The field never emptied", () => expect(composerText(field())).toBe(""));
  expect(page()).not.toContain(managerWords.onItsWay);
  await write(field(), "And my hiring");
  await until("It never said why it waits", () => expect(page()).toContain(managerWords.onItsWay));
  await click(sendButton());
  await act(async () => home.resolve());
  await until("It never opened", () => expect(history.at(-1)!.path).toMatch(/^\/tasks\//u));
  await until("The words never came along", () =>
    expect(composerText(field())).toBe("And my hiring"),
  );
  expect(taskList(client.getSnapshot()).chats).toHaveLength(1);
  expect(started).toHaveBeenCalledOnce();
});

it.each([
  ["with what was written", "Run my hiring", "Run my hiring"],
  ["without the hello nobody sent", null, ""],
])("leads to a chat that began somewhere else, %s", async (_case, written, brought) => {
  await mount("/");
  await setUp();
  if (written !== null) await write(field(), written);
  await text(own, "Ada");
  await until("The chat never opened", () => expect(history.at(-1)!.path).toBe(`/tasks/${own}`));
  await until("The composer never wrote to it", () =>
    expect(field().getAttribute("aria-placeholder")).toBe("Text Ada…"),
  );
  await until("The words never came along", () => expect(composerText(field())).toBe(brought));
  // Back goes past where it was set up.
  expect(history.some(({ search }) => search.includes("draft=manager"))).toBe(true);
  await act(async () => void goTo!(-1));
  expect(history.at(-1)!.search).not.toContain("draft=manager");
});

it("opens in place of where it was set up, so Back never starts another", async () => {
  await mount("/");
  await setUp();
  await readyToSend();
  await click(sendButton());
  await until("It never opened", () => expect(history.at(-1)!.path).toMatch(/^\/tasks\//u));
  await until("The Home never made it", () =>
    expect(taskList(client.getSnapshot()).chats).toHaveLength(1),
  );
  await act(async () => void goTo!(-1));
  expect(history.at(-1)!.path).toBe("/");
  expect(element(".hero__title").textContent).not.toBe(managerWords.name);
  expect(offer()).toBeNull();
});

it("goes back to the new task for words taken back while a manager is set up", async () => {
  await mount("/");
  watchStarts(async () => {
    throw new HostClientRequestError({ code: "forbidden", message: "No.", status: 403 });
  });
  await write(field(), "Plan the week");
  const send = () => element<HTMLButtonElement>('button[aria-label="Start task"]');
  await until("Send never became ready", () => {
    expect(send().disabled).toBe(false);
    expect(send().getAttribute("aria-disabled")).not.toBe("true");
  });
  await click(send());
  const refused = () => element(".delivery [role=status]");
  await until("The refusal never came back", () =>
    expect(refused().textContent).toContain("Not sent."),
  );
  await setUp();
  await click(element("button", refused()));
  await until("The words never came back", () =>
    expect(composerText(field())).toBe("Plan the week"),
  );
  expect(history.at(-1)!.path).toBe("/");
});

const sendButton = () => element<HTMLButtonElement>(`button[aria-label="${managerWords.start}"]`);
const field = () => composerField(document.body);
/** The page the offer opens, once it is ready to send from. */
async function setUp() {
  await click(offer()!.querySelector(".side-task__main")!);
  await until("The first words never stood in the composer", () =>
    expect(composerText(field())).toBe(managerWords.hello),
  );
}
const readyToSend = () =>
  until("Send never became ready", () => {
    expect(sendButton().disabled).toBe(false);
    expect(sendButton().getAttribute("aria-disabled")).not.toBe("true");
  });

it("says what their own words start, as they see it sent, once however often it is sent", async () => {
  await mount("/");
  const started = watchStarts(async () => {
    throw new HostClientRequestError({ code: "forbidden", message: "No.", status: 403 });
  });
  await setUp();
  await write(field(), "Run my hiring");
  await readyToSend();
  await click(sendButton());
  const refused = await until("The refusal never came back", () => {
    const row = element(".delivery [role=status]").closest(".delivery")!;
    expect(row.textContent).toContain("Not sent.");
    return row;
  });
  const said = managerFirstMessage("Run my hiring");
  expect(said).toContain("Run my hiring");
  const asked = (call: number) => started.mock.calls[call]![0].content;
  expect(asked(0)).toEqual([{ type: "text", text: said }]);
  for (const words of said.split("\n\n")) expect(refused.textContent).toContain(words);
  expect(offer()?.textContent).toContain(managerWords.notSent);
  // Taken back, it is what was sent, and sent again it is the same.
  await click(element("button", element("[role=status]", refused)));
  await until("The words never came back", () => expect(composerText(field())).toBe(said));
  await until("It never offered one again", () =>
    expect(offer()?.textContent).toContain(managerWords.sayHi),
  );
  await readyToSend();
  await click(sendButton());
  await until("It was never sent again", () => expect(started).toHaveBeenCalledTimes(2));
  expect(asked(1)).toEqual(asked(0));
});

it("takes a file too large to attach into the folder it will work in", async () => {
  await mount("/");
  await setUp();
  const put = vi
    .spyOn(client, "putFile")
    .mockResolvedValue({ status: "ok", path: "Uploads/film.mov", received: 1 });
  const film = new File(["film"], "film.mov");
  Object.defineProperty(film, "size", { value: attachmentMaxBytes + 1 });
  const input = element<HTMLInputElement>('input[type="file"]');
  Object.defineProperty(input, "files", { configurable: true, value: [film] });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await until("The file never went", () => expect(put).toHaveBeenCalled());
  expect(put.mock.calls[0]![0].place).toMatchObject({ folder: managerStart.folder });
});

it("keeps whoever the person texts over the tasks, out of the list that scrolls", async () => {
  await mount(`/tasks/${own}`);
  const chats = () => [
    ...element(".side-chats").querySelectorAll<HTMLElement>(":scope > [data-motion-key]"),
  ];
  const tasks = element(".side-section--tasks > .side-list");
  expect(chats()).toEqual([offer()]);
  await text(own, managerStart.title);
  // It takes the offer's place, as someone to text.
  expect(offer()).toBeNull();
  expect(chats()).toEqual([row(own)]);
  const field = () => composerField(document.body).getAttribute("aria-placeholder");
  await until("The composer never wrote to it", () => expect(field()).toBe("Text your manager…"));
  await text(own, "Ada");
  expect(row(own).querySelector(".contact-avatar")).not.toBeNull();
  await until("The new name never showed", () => expect(field()).toBe("Text Ada…"));
  // One in use anywhere is one: a second stands beside it.
  await text(other, "Max");
  expect(chats().map((item) => item.dataset.threadId)).toEqual(
    expect.arrayContaining([own, other]),
  );
  expect(tasks.isConnected).toBe(true);
  expect(tasks.querySelector(".contact-avatar")).toBeNull();
  // Whatever the list under them turns to, they stay.
  await click(element(".side-view-pick"));
  await click(
    [...document.querySelectorAll('[role="menuitemradio"]')].find((item) =>
      item.textContent?.startsWith("Scheduled"),
    )!,
  );
  expect(tasks.getAttribute("aria-label")).toBe("Scheduled");
  expect(chats()).toHaveLength(2);
});

it("is suggested, or not, as Settings says for this device", async () => {
  await mount("/settings/general");
  const suggest = () => element<HTMLInputElement>("#settings-manager input[role=switch]");
  expect(suggest().checked).toBe(true);
  expect(offer()).not.toBeNull();
  await click(suggest());
  expect(suggest().checked).toBe(false);
  expect(offer()).toBeNull();
  expect(client.browserPreferences.suggestsManager).toBe(false);
  await click(suggest());
  expect(offer()).not.toBeNull();
});

it("is turned off from Settings by name, once the person has said so", async () => {
  // Its own conversation, at work, is under Settings, which stays open over it.
  let busy = "";
  await mount((source) => {
    busy = taskList(source.getSnapshot()).open.find(({ tone }) => tone === "working")!.threadId;
    return `/tasks/${busy}`;
  });
  await act(async () => void goTo!("/settings/general"));
  await text(busy, "Ada");
  await text(other, "Max");
  const cards = () => [
    ...document.querySelectorAll<HTMLElement>(".card__row:has(.contact-avatar)"),
  ];
  expect(cards()).toHaveLength(2);
  expect(document.querySelector("#settings-manager input")).toBeNull();
  const turnOff = (name: string) =>
    element<HTMLButtonElement>(`button[aria-label="${managerWords.turnOff} ${name}"]`);
  const press = async (button: HTMLButtonElement) => {
    button.focus();
    await click(button);
  };
  const set = client.setTaskDone.bind(client);
  let home = deferred<void>();
  const done = vi.spyOn(client, "setTaskDone").mockImplementation(async (...args) => {
    await home.promise;
    await set(...args);
  });

  await press(turnOff("Ada"));
  expect(dialog()?.textContent).toContain("Turn off Ada?");
  // What it starts or ends by itself meanwhile changes nothing about the question.
  expect(thread(busy).status).toBe("running");
  await act(async () => void (await client.stopTask(busy)));
  expect(thread(busy).status).toBe("idle");
  await act(async () => void (await client.renameThread(busy, "Eve")));
  expect(dialog()?.textContent).toContain("Turn off Ada?");
  await click(answer("Cancel"));
  expect(dialog()).toBeNull();
  expect(done).not.toHaveBeenCalled();

  await press(turnOff("Eve"));
  await press(answer("Turn off"));
  // Until the Home answers its row is there, with the keyboard back on it.
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(turnOff("Eve"));
  await act(async () => home.resolve());
  await until("It was never turned off", () => expect(thread(busy).doneAt).not.toBeNull());
  expect(done).toHaveBeenCalledExactlyOnceWith(busy, true);
  expect(history.at(-1)!.path).toBe("/settings/general");
  // The keyboard goes to the one that is left, then to whether to suggest one.
  await until("The keyboard was lost with the row", () =>
    expect(document.activeElement).toBe(turnOff("Max")),
  );
  expect(cards()).toHaveLength(1);
  home = deferred<void>();
  await press(turnOff("Max"));
  await press(answer("Turn off"));
  await act(async () => home.resolve());
  // Having had one, they are not asked to have one: that is theirs to turn on.
  const suggest = () => element<HTMLInputElement>("#settings-manager input[role=switch]");
  await until("The switch never came", () => expect(document.activeElement).toBe(suggest()));
  expect(suggest().checked).toBe(false);
  expect(offer()).toBeNull();
  await click(suggest());
  expect(offer()).not.toBeNull();
});

it("is not offered again once the last one ended somewhere else", async () => {
  await mount("/");
  expect(offer()).not.toBeNull();
  await text(own, "Ada");
  expect(offer()).toBeNull();
  const seen = vi.fn();
  const watching = new MutationObserver(() => offer() && seen());
  watching.observe(document.body, { childList: true, subtree: true });
  await act(async () => void (await client.setTaskDone(own, true)));
  await until("It never left", () => expect(document.querySelector(".side-chats")).toBeNull());
  watching.disconnect();
  expect(offer()).toBeNull();
  expect(seen).not.toHaveBeenCalled();
});

it.each(["starts work", "switches runs"])(
  "asks again if the chat %s while Turn off is open",
  async (change) => {
    await mount("/", { mock: { automations: "absent" } });
    const running = client
      .getSnapshot()
      .threads.find((item) => item.listed && item.status === "running")!;
    const id = change === "starts work" ? own : running.id;
    await text(id, "Ada");
    const done = vi.spyOn(client, "setTaskDone").mockResolvedValue(undefined);
    await act(async () => {
      row(id).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await click(choice(managerWords.turnOff)!);
    const snapshot = client.getSnapshot();
    if (change === "starts work") {
      expect(thread(id).status).toBe("idle");
      expect(dialog()?.textContent).not.toMatch(/work stops/iu);
      vi.spyOn(client, "getSnapshot").mockReturnValue({
        ...snapshot,
        threads: snapshot.threads.map((item) =>
          item.id === id ? { ...item, status: "running" } : item,
        ),
      });
    } else {
      expect(dialog()?.textContent).toMatch(/work stops/iu);
      expect(snapshot.runQueue.some((run) => run.threadId === id)).toBe(true);
      vi.spyOn(client, "getSnapshot").mockReturnValue({
        ...snapshot,
        runQueue: snapshot.runQueue.map((run) =>
          run.threadId === id ? { ...run, id: "replacement-run" } : run,
        ),
      });
    }
    await click(answer("Turn off"));
    expect(done).not.toHaveBeenCalled();
    expect(dialog()?.textContent).toMatch(/work stops/iu);
    await click(answer("Turn off"));
    expect(done).toHaveBeenCalledExactlyOnceWith(id, true);
  },
);

it("warns that Turn off pauses automations in separate tasks, which ordinary Done leaves running", async () => {
  await mount("/");
  await act(async () => {
    await client.setTaskDone(own, true);
    await client.setTaskDone(own, false);
  });
  const { accessMode, environmentId, harnessInstanceId, modelSelection } = thread(own);
  await act(async () => {
    const child = await client.seedTask({
      accessMode,
      environmentId,
      harnessInstanceId,
      modelSelection,
      parentThreadId: own,
      title: "Price watch",
    });
    await client.dispatch({
      type: "trigger.create",
      idempotencyKey: "price-watch",
      input: {
        anchorThreadId: child.id,
        name: "Price watch",
        source: { kind: "watch" },
        script: { interpreter: null, text: "void 0" },
      },
    });
  });
  const done = vi.spyOn(client, "setTaskDone");
  await click(element(".side-row-action", row(own)));
  expect(done).toHaveBeenCalledExactlyOnceWith(own, true);
  await act(async () => client.setTaskDone(own, false));
  expect(client.getSnapshot().threadAutomations[own]).toMatchObject([
    { name: "Price watch", paused: false, ended: false },
  ]);
  // A separate automation alone needs no question. Mention it when Done already has to ask.
  await act(async () => {
    await client.dispatch({
      type: "trigger.create",
      idempotencyKey: "local-watch",
      input: {
        anchorThreadId: own,
        name: "Local watch",
        source: { kind: "watch" },
        script: { interpreter: null, text: "void 0" },
      },
    });
  });
  await click(element(".side-row-action", row(own)));
  expect(dialog()?.textContent).toMatch(/paus.*automation.*this task/iu);
  expect(dialog()?.textContent).toMatch(/independent automations.*report.*reopen/iu);
  await click(answer("Cancel"));
  await text(own, "Ada");
  await act(async () => {
    row(own).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  });
  await click(choice(managerWords.turnOff)!);
  expect(dialog()?.textContent).toContain("Turn off Ada?");
  expect(dialog()?.textContent).toMatch(/paus.*automation.*(?:own|other|separate) tasks/iu);
  expect(dialog()?.textContent).toMatch(/reopen.*(?:won['’]t|doesn['’]t|will not|does not)/iu);
  expect(dialog()?.textContent).toMatch(/automation tasks.*queued messages.*requests/iu);
  expect(dialog()?.textContent).not.toMatch(/keep running|reports/iu);
  await click(answer("Cancel"));
  expect(thread(own).doneAt).toBeNull();
});

it("is turned off from its menus, never marked Done, and the next task takes its place", async () => {
  await mount(`/tasks/${own}`);
  await text(own, "Ada");
  const next = taskList(client.getSnapshot()).open[0]!.threadId;
  expect(row(own).querySelector(".side-row-action")).toBeNull();
  await act(async () => {
    row(own).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  });
  expect(choice("Mark Done")).toBeUndefined();
  // It has no place among the tasks to change, and is never put away until later.
  expect(choice("Pin")).toBeUndefined();
  expect(choice("Mark unread")).toBeDefined();
  expect(choice("Remind me…")).toBeUndefined();
  await click(choice(managerWords.turnOff)!);
  expect(dialog()?.textContent).toMatch(/any automation tasks.*queued messages.*requests.*pause/iu);
  await click(answer("Cancel"));

  await click(element(".conv-header__menu"));
  expect(choice("Mark Done")).toBeUndefined();
  await click(choice(managerWords.turnOff)!);
  await click(answer("Turn off"));
  await until("The next task never opened", () =>
    expect(history.at(-1)!.path).toBe(`/tasks/${next}`),
  );
  expect(thread(own).doneAt).not.toBeNull();
});

it("comes back from Done to its place over the tasks", async () => {
  await mount("/");
  await text(own, "Ada");
  await act(async () => void (await client.setTaskDone(own, true)));
  await click(element(".side-view-pick"));
  await click(
    [...document.querySelectorAll('[role="menuitemradio"]')].find((item) =>
      item.textContent?.startsWith("Done"),
    )!,
  );
  await until("Done never listed it", () => row(own));
  // Among what is over it is over: it says no time, and steps back like the rest.
  expect(row(own).querySelector(".contact-avatar")).not.toBeNull();
  expect(row(own).querySelector("time")).toBeNull();
  expect(row(own).classList.contains("is-quiet")).toBe(true);
  await click(element('[aria-label="Reopen: Ada"]', row(own)));
  await until("It never came back", () =>
    expect(element(".side-chats").contains(row(own))).toBe(true),
  );
  expect(row(own).querySelector("time")).not.toBeNull();
});

it("lists a chat on one line: who, and a dot once it has texted", async () => {
  const threadId = own;
  const sent = new Date().toISOString();
  const facts: Partial<HostSnapshot["threads"][number]> = {
    latestDirectMessageAt: sent,
    latestRunCompletedAt: "2026-12-24T10:00:00.000Z",
    pendingRequests: 0,
    // Its own work, under way.
    status: "running",
  };
  await mount("/", {
    hostClient: (source) => {
      const read = source.getSnapshot.bind(source);
      let last: HostSnapshot | null = null;
      let shown: HostSnapshot | null = null;
      vi.spyOn(source, "getSnapshot").mockImplementation(() => {
        const next = read();
        if (last !== next) {
          last = next;
          const chat = <T extends { id: string }>(item: T): T =>
            item.id === threadId ? { ...item, chat: true, title: "Ada", ...facts } : item;
          const entries = (list: NonNullable<HostSnapshot["tasks"]>["entries"]) =>
            list.map((entry) =>
              entry.thread.id === threadId
                ? { ...entry, lastReply: "Your flight moved to 10.", thread: chat(entry.thread) }
                : entry,
            );
          shown = {
            ...next,
            activeTasks: entries(next.activeTasks),
            tasks: next.tasks && { ...next.tasks, entries: entries(next.tasks.entries) },
            threads: next.threads.map(chat),
            waitingRequests: [],
          };
        }
        return shown as ReturnType<typeof read>;
      });
      return source;
    },
  });
  const ada = () => row(threadId);
  await until("The chat never showed", () => expect(ada().textContent).toContain("Ada"));
  // What it said is in the chat, and work of its own is not said.
  expect(ada().textContent).toBe("Ada");
  expect(ada().querySelector(".task-row__unread")).not.toBeNull();
  expect(ada().querySelector(".working-ring")).toBeNull();
  expect(ada().querySelector('[aria-label^="Mark Done"]')).toBeNull();
  expect(ada().querySelector("a")?.getAttribute("aria-label")).toBe("Ada, unread");
  await act(async () => void (await client.visitThread(threadId, sent)));
  await until("The time never took the dot's place", () =>
    expect(ada().querySelector("time")?.getAttribute("datetime")).toBe(sent),
  );
  expect(ada().querySelector(".task-row__unread")).toBeNull();
});

it("is not offered by a Home that has no chats", async () => {
  await mount("/", {
    hostClient: (source) => {
      const read = source.getSnapshot.bind(source);
      let last: HostSnapshot | null = null;
      let shown: HostSnapshot | null = null;
      vi.spyOn(source, "getSnapshot").mockImplementation(() => {
        const next = read();
        if (next !== last || !shown) shown = { ...(last = next), chatTasksAvailable: false };
        return shown as ReturnType<typeof read>;
      });
      return source;
    },
  });
  expect(page()).toContain("New task");
  expect(offer()).toBeNull();
});

const run = (id: string, personWaiting: boolean, reply: string): RunEntry => ({
  createdAt: "2026-12-24T10:00:00.000Z",
  error: null,
  id: `run:${id}`,
  kind: "run",
  personWaiting,
  replyMessageId: reply,
  runId: id,
  status: "completed",
});
const words = (id: string, runId: string, body: string, more: Partial<MessageEntry> = {}) =>
  ({
    author: {
      kind: "agent",
      displayName: "Opensteer",
      runId,
      threadId: own,
    } as MessageEntry["author"],
    body,
    createdAt: "2026-12-24T10:00:01.000Z",
    id,
    kind: "message",
    messageKind: "assistant",
    published: true,
    runId,
    ...more,
  }) satisfies MessageEntry;
const talk = (userId: string): TranscriptEntry[] => [
  words("ask", "one", "When do I fly?", {
    author: { kind: "human", displayName: "Tim", userId } as MessageEntry["author"],
    messageKind: "input",
  }),
  run("one", true, "answer"),
  words("answer", "one", "Friday at 9."),
];
/** What a Run nobody wrote in did. */
const ownWork = (): TranscriptEntry[] => [
  words("wake", "two", "Look around", {
    author: { kind: "trigger", displayName: "Wake" } as MessageEntry["author"],
    messageKind: "input",
  }),
  run("two", false, "report"),
  words("report", "two", "Checked mail and calendar."),
];
const transcript = () => element('[role="log"]').textContent ?? "";
const choose = async (label: string) => {
  await click(element(".conv-header__menu"));
  await act(async () => choice(label)!.click());
};

/** Opens a chat that holds these; `earlier` has it hold more than is loaded. */
async function openChat(
  entries: (userId: string) => readonly TranscriptEntry[],
  { address = "", earlier = false } = {},
) {
  const threadId = own;
  await mount(`/tasks/${threadId}${address}`, {
    hostClient: (source) => {
      const read = source.getSnapshot.bind(source);
      const cache = new WeakMap<object, unknown>();
      const chat = <T extends { id: string }>(thread: T) =>
        thread.id === threadId ? { ...thread, chat: true, status: "idle" } : thread;
      vi.spyOn(source, "getSnapshot").mockImplementation(() => {
        const next = read();
        if (!cache.has(next))
          cache.set(next, {
            ...next,
            requests: { ...next.requests, [threadId]: [] },
            runQueue: next.runQueue.filter((item) => item.threadId !== threadId),
            threads: next.threads.map(chat),
            transcripts: { ...next.transcripts, [threadId]: entries(next.user!.id) },
          });
        return cache.get(next) as ReturnType<typeof read>;
      });
      if (earlier) {
        const view = source.getThreadTranscript.bind(source);
        const held = new WeakMap<object, object>();
        vi.spyOn(source, "getThreadTranscript").mockImplementation((id) => {
          const store = view(id);
          if (!store || id !== threadId) return store;
          return {
            ...store,
            subscribe: store.subscribe.bind(store),
            getSnapshot: () => {
              const now = store.getSnapshot();
              if (!held.has(now)) held.set(now, { ...now, hasMore: true });
              return held.get(now) as typeof now;
            },
          };
        });
        vi.spyOn(source, "loadEarlierTranscript").mockResolvedValue(false);
      }
      return source;
    },
  });
}

it.each([false, true])(
  "keeps a follow-up confirmed only by the queue on reconnect (truncated %s)",
  async (truncated) => {
    await openChat(talk);
    const view = client.getThreadTranscript(own);
    const initial = view.getSnapshot();
    const outbox = hostMessageOutbox(client)!;
    const reply = Promise.withResolvers<never>();
    const dispatch = vi.spyOn(client, "dispatch").mockReturnValueOnce(reply.promise);
    const body = "And check Friday afternoon";
    await write(field(), body);
    await act(async () => {
      element<HTMLButtonElement>(".composer__send").click();
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
    });
    const { localId: clientSendKey } = outbox.getSnapshot().messages[0]!;
    await act(async () => {
      client.goOffline();
      reply.reject(new HostTransportError("unreachable", { outcomeUnknown: true }));
      await vi.waitFor(() => expect(outbox.getSnapshot().messages[0]?.uncertain).toBe(true));
    });
    expect(transcript()).toContain("Not confirmed yet");
    expect(transcript()).toContain(body);

    // The Home has it, but no Run has taken it into the transcript yet.
    const userId = client.getSnapshot().user!.id;
    const id = createId("message");
    const message = {
      id,
      author: { kind: "human" as const, userId, principalId: userId, displayName: "Me" },
      clientSendKey,
      createdAt: "2026-12-24T10:00:02.000Z",
      preview: truncated ? "And check Friday" : body,
      truncated,
      revision: 0,
    };
    const read = vi.spyOn(view, "getSnapshot").mockReturnValue({
      ...initial,
      inputQueue: {
        threadId: ThreadIdSchema.parse(own),
        revision: "2",
        paused: false,
        steerRunId: null,
        items: [
          {
            message,
            input: { messageId: id, state: "pending", queueRank: "1" },
            canEdit: true,
            canCancel: true,
            canMove: false,
            canSteer: false,
            lease: null,
          },
        ],
      },
    });
    await act(async () => {
      await client.load();
      await vi.waitFor(() => expect(outbox.getSnapshot().messages).toEqual([]));
    });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(transcript()).not.toContain("Not confirmed yet");
    const bubble = `[data-message-id="${id}"]`;
    const bubbles = () =>
      [...document.querySelectorAll(`${bubble} .message-fold`)].map((node) => node.textContent);
    expect(bubbles()).toEqual([truncated ? "And check Friday…" : body]);
    if (truncated) {
      expect(element(bubble).textContent).not.toContain("Show more");
      expect(element(bubble).querySelector('[aria-label="Copy message"]')).toBeNull();
    }

    // A Run takes it before the queue read catches up.
    const taken = words(id, "next", body, {
      author: message.author,
      clientSendKey,
      messageKind: "input",
    });
    read.mockReturnValue({ ...view.getSnapshot(), entries: [...initial.entries, taken] });
    await act(async () => void (await client.renameThread(own, "Ada")));
    expect(bubbles()).toEqual([body]);
    expect(element(bubble).querySelector('[aria-label="Copy message"]')).not.toBeNull();
  },
);

it("shows what it says to the person, and all it did when asked", async () => {
  const threadId = own;
  await openChat((userId) => {
    const [wake, ran, report] = ownWork();
    const sent = words("sent", "two", "Your flight moved to 10.", { direct: true });
    return [...talk(userId), wake!, ran!, sent, report!];
  });
  await until("The chat never said its words", () =>
    expect(transcript()).toContain("Your flight moved to 10."),
  );
  expect(transcript()).toContain("Friday at 9.");
  for (const own of ["Checked mail", "Look around"]) expect(transcript()).not.toContain(own);
  // One cuts back or copies a transcript, not what was texted.
  const cuts = () => document.querySelectorAll('[aria-label$=" from here"]').length;
  expect(cuts()).toBe(0);
  expect(document.querySelector(".transcript--conversation")).not.toBeNull();

  const whole = vi.spyOn(client, "showWholeTranscript");
  const composer = field();
  await choose(managerWords.log);
  await until("The whole never showed", () =>
    expect(transcript()).toContain("Checked mail and calendar."),
  );
  expect(whole).toHaveBeenCalledExactlyOnceWith(threadId);
  expect(cuts()).toBeGreaterThan(0);
  // The way back is in the bar, and leaves the keyboard on the name beside it.
  const back = element<HTMLButtonElement>(".conv-header__bar .conv-header__back");
  expect(back.textContent).toBe(managerWords.chat);
  back.focus();
  await click(back);
  await until("The chat never came back", () =>
    expect(transcript()).not.toContain("Checked mail and calendar."),
  );
  expect(transcript()).toContain("Your flight moved to 10.");
  expect(document.activeElement).toBe(element(".conv-header__menu"));
  // One field for both, so what is being written stays as it is.
  expect(field()).toBe(composer);
});

it("shows all it did for a link to something only that holds, and the chat again when asked", async () => {
  await openChat((userId) => [...talk(userId), ...ownWork()], { address: "?messageId=report" });
  await until("What the link names never showed", () =>
    expect(transcript()).toContain("Checked mail and calendar."),
  );
  await until("It was never marked", () =>
    expect(element('[data-message-id="report"]').classList).toContain("transcript__found"),
  );
  await choose(managerWords.chat);
  expect(transcript()).not.toContain("Checked mail and calendar.");
  // What the chat does show is shown there.
  await act(async () => void goTo!(`/tasks/${own}?messageId=answer`));
  await until("It was never marked", () =>
    expect(element('[data-message-id="answer"]').classList).toContain("transcript__found"),
  );
  expect(transcript()).not.toContain("Checked mail and calendar.");
});

async function linkedWork() {
  let work: TranscriptEntry[] = [];
  await openChat((userId) => [...work, ...talk(userId)], { earlier: true });
  const reads: ((landed: boolean) => void)[] = [];
  vi.mocked(client.loadEarlierTranscript).mockImplementation((_threadId, options) =>
    options?.throughItemId ? new Promise((resolve) => reads.push(resolve)) : Promise.resolve(false),
  );
  await act(async () => void goTo!(`/tasks/${own}?messageId=report`));
  await until("It was never looked for", () => expect(reads).toHaveLength(1));
  work = ownWork();
  await act(async () => void (await client.renameThread(own, "Ada")));
  await until("What the link names never showed", () =>
    expect(transcript()).toContain("Checked mail and calendar."),
  );
  expect(reads).toHaveLength(2);
  return {
    reads,
    remove: async () => {
      work = [];
      await act(async () => void (await client.renameThread(own, "Max")));
    },
  };
}

it("marks what a link names in its own work once all of it is there, read for that a second time", async () => {
  const { reads } = await linkedWork();
  // The second read took over from the first, which then brings nothing.
  await act(async () => {
    reads[0]!(false);
    reads[1]!(true);
  });
  await until("It was never marked", () =>
    expect(element('[data-message-id="report"]').classList).toContain("transcript__found"),
  );
  expect(document.querySelector(".ref-unavailable")).toBeNull();
});

it("offers a retry when a refresh loses the link during the second read", async () => {
  const { reads, remove } = await linkedWork();
  await remove();
  await act(async () => {
    reads[0]!(false);
    reads[1]!(false);
  });
  await until("The replacement read lost the link", () =>
    expect(element(".ref-unavailable").textContent).toContain("Try again"),
  );
});

it("keeps a chat open when the reader moves on before linked work arrives", async () => {
  let work: TranscriptEntry[] = [];
  await openChat((userId) => [...work, ...talk(userId)], { earlier: true });
  const read = Promise.withResolvers<boolean>();
  vi.mocked(client.loadEarlierTranscript).mockImplementation((_id, options) =>
    options?.throughItemId ? read.promise : Promise.resolve(false),
  );
  await act(async () => void goTo!(`/tasks/${own}?messageId=report`));
  await until("The link never read back", () =>
    expect(client.loadEarlierTranscript).toHaveBeenCalledWith(own, { throughItemId: "report" }),
  );
  await act(async () => {
    element(".transcript-scroll").dispatchEvent(new Event("wheel"));
  });
  work = ownWork();
  await act(async () => void (await client.renameThread(own, "Ada")));
  await act(async () => read.resolve(true));
  expect(transcript()).toContain("Friday at 9.");
  expect(transcript()).not.toContain("Checked mail and calendar.");
  expect(document.querySelector(".ref-unavailable")).toBeNull();
});

it("offers a retry when a linked chat read ends with no replacement", async () => {
  await openChat(talk, { earlier: true });
  await act(async () => void goTo!(`/tasks/${own}?messageId=report`));
  await until("The unread link offered no retry", () =>
    expect(element(".ref-unavailable").textContent).toContain("Try again"),
  );
});

it.each([true, false])("holds the previous hit for a Run link, success %s", async (lands) => {
  await openChat(() => []);
  const view = client.getThreadTranscript(own);
  const initial = view.getSnapshot();
  const userId = client.getSnapshot().user!.id;
  const [ask, started, answer] = talk(userId);
  if (ask?.kind !== "message") throw new Error("Missing question");
  const page = {
    messageId: "hit",
    earlier: false,
    later: false,
    entries: [
      { ...ask, id: "earlier-question", runId: "older" },
      run("older", true, "hit"),
      words("hit", "older", "Earlier search match"),
    ],
  };
  const live: TranscriptEntry[] = [
    ask,
    started!,
    {
      kind: "reasoning",
      id: "work",
      runId: "one",
      createdAt: ask.createdAt,
      state: "done",
      text: "Reading the schedule",
    },
    answer!,
  ];
  let shown = initial;
  const read = Promise.withResolvers<boolean>();
  const older = vi.spyOn(client, "loadEarlierTranscript").mockImplementation(() => read.promise);
  vi.spyOn(view, "getSnapshot").mockImplementation(() => shown);
  const around = vi.fn(async (request: unknown) => {
    shown = request === null ? { ...initial, entries: live } : { ...initial, messageContext: page };
    await client.renameThread(own, request === null ? "Current" : "Earlier");
    return true;
  });
  view.readMessageContext = around;
  await act(async () => void goTo!(`/tasks/${own}?messageId=hit`));
  await until("Did not show the earlier hit", () =>
    expect(transcript()).toContain("Earlier search match"),
  );
  await act(async () => void goTo!(`/tasks/${own}?messageId=ask&runId=one`));
  await until("The Run link did not read the live history", () =>
    expect(older).toHaveBeenCalledWith(own, { throughItemId: "ask" }),
  );
  expect(around).toHaveBeenCalledTimes(1);
  expect(transcript()).toContain("Earlier search match");
  expect(document.querySelector(".activity__body")).toBeNull();
  await act(async () => {
    if (lands) {
      shown = { ...shown, entries: live };
      await client.renameThread(own, "Loaded");
    }
    read.resolve(lands);
  });
  if (lands) {
    await until("The Run activity did not open", () =>
      expect(element(".activity__body").textContent).toContain("Reading the schedule"),
    );
    expect(transcript()).toContain("Friday at 9.");
    expect(transcript()).not.toContain("Earlier search match");
    expect(around).toHaveBeenLastCalledWith(null);
    expect(document.querySelector(".ref-unavailable")).toBeNull();
  } else {
    expect(transcript()).toContain("Earlier search match");
    expect(around).toHaveBeenCalledTimes(1);
    expect(element(".ref-unavailable").textContent).toContain("Try again");
  }
});

it("says so in a chat just made, with nothing in it at all", async () => {
  await mount("/");
  const { accessMode, environmentId, harnessInstanceId, modelSelection } = thread(own);
  const quiet = await client.seedTask({
    accessMode,
    environmentId,
    harnessInstanceId,
    modelSelection,
    title: "Quiet",
  });
  await text(quiet.id, "Quiet");
  await act(async () => void goTo!(`/tasks/${quiet.id}`));
  await until("The chat stood blank", () => expect(transcript()).toContain(managerWords.silent));
});

it.each([
  [false, managerWords.silent],
  [true, managerWords.silentLately],
])("says so when nothing said is there to show, more of it before: %s", async (earlier, says) => {
  await openChat(ownWork, { earlier });
  await until("The chat stood blank", () => expect(transcript()).toContain(says));
  expect(transcript()).not.toContain("Checked mail");
  expect(document.querySelector(".transcript__load-earlier") !== null).toBe(earlier);
});

it("says in Settings what a list says of it, else that it works", async () => {
  await mount("/settings/general");
  await text(own, "Ada");
  await text(other, "Max");
  const [asks, works] = [own, other].map((id) => {
    const { line } = taskList(client.getSnapshot()).chats.find(({ threadId }) => threadId === id)!;
    return line;
  });
  const card = (name: string) =>
    [...document.querySelectorAll(".card__row:has(.contact-avatar)")].find((item) =>
      item.textContent?.startsWith(name),
    )!;
  for (const [name, line] of [
    ["Ada", asks],
    ["Max", works],
  ] as const)
    expect(card(name).textContent).toContain(line || managerWords.working);
  expect([asks, works].filter(Boolean).length).toBeGreaterThan(0);
});
