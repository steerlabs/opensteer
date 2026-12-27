import { expect, it } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import { BrowserPreferences, type BrowserPreferencesStorage } from "./browser-preferences.js";
import {
  chatRecipient,
  chatTimeLabel,
  contactInitial,
  managerFirstMessage,
  managerStart,
  managerWords,
  offersManager,
  startsManager,
} from "./personal-manager.js";
import { taskDoneQuestion, taskList } from "./task-list.js";

it("says when a chat last spoke as a list of texts does", () => {
  const now = new Date(2026, 11, 24, 9, 0).getTime();
  const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 30).toISOString();
  expect(chatTimeLabel(at(24, 8), now)).toMatch(/30/u);
  // Yesterday by the calendar, not by hours.
  expect(chatTimeLabel(at(23, 23), now)).toBe("Yesterday");
  const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" });
  expect(chatTimeLabel(at(20, 8), now)).toBe(weekday.format(new Date(2026, 11, 20)));
  expect(chatTimeLabel(at(2, 8), now)).toMatch(/2/u);
  expect(chatTimeLabel("", now)).toBe("");
});

it("writes to a chat by its name, and to the person's manager until it has one", () => {
  expect(chatRecipient("Ada").name).toBe("Ada");
  expect(chatRecipient(managerStart.title).name).toBe("your manager");
  expect(contactInitial(" ada")).toBe("A");
  expect(contactInitial("")).toBe("");
});

it("starts one with what they wrote, saying what it starts", () => {
  expect(managerFirstMessage(" ")).toBe(managerWords.hello);
  const own = "hi, I’m Sam\n\nYou’re my personal manager now.";
  expect(managerFirstMessage("hi, I’m Sam\n")).toBe(own);
  // Said already: as the app wrote it, in an edited hello, or in what was taken back and sent again.
  for (const says of [
    managerWords.hello,
    own,
    "Hey! You're my personal manager. Start with my inbox.",
    `${managerWords.hello} I’m Sam.`,
  ])
    expect(managerFirstMessage(says)).toBe(says);
});

it("starts one with what they send, its files and places as they are", () => {
  const file = {
    type: "artifact" as const,
    artifactId: "art_1",
    mediaType: "text/plain",
    name: "me.txt",
  };
  const said = (text: string) => ({ type: "text" as const, text });
  expect(startsManager([file])).toEqual({
    ...managerStart,
    content: [said(managerWords.hello), file],
  });
  const own = startsManager([said("hi, I’m Sam"), file]);
  expect(own.content).toEqual([said("hi, I’m Sam\n\nYou’re my personal manager now."), file]);
  expect(startsManager(own.content)).toEqual(own);
});

it("has one to offer to someone who texts nobody", () => {
  const client = new MockHostClient({ latencyMs: 0 });
  const snapshot = client.getSnapshot();
  const list = taskList(snapshot);
  expect(offersManager(snapshot, list)).toBe(true);
  expect(offersManager({ ...snapshot, tasks: null }, list)).toBe(false);
  expect(offersManager({ ...snapshot, chatTasksAvailable: false }, list)).toBe(false);
  // Whoever they text is someone to text, whatever it is called and wherever it works.
  const entry = snapshot.tasks!.entries[0]!;
  const tasks = {
    ...snapshot.tasks!,
    entries: [{ ...entry, thread: { ...entry.thread, chat: true, doneAt: null } }],
  };
  const texting = taskList({ ...snapshot, activeTasks: [], tasks });
  expect(texting.chats).toHaveLength(1);
  expect(offersManager(snapshot, texting)).toBe(false);
  client.dispose();
});

it("keeps whether to suggest one on the device, for that person alone", () => {
  const values = new Map<string, string>();
  const storage: BrowserPreferencesStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
    keys: () => [...values.keys()],
  };
  const preferences = new BrowserPreferences(storage);
  let heard = 0;
  preferences.subscribe(() => (heard += 1));
  preferences.setScope({ deploymentId: "dep_1", userId: "usr_1" });
  expect(preferences.suggestsManager).toBe(true);
  preferences.suggestsManager = false;
  expect(heard).toBe(2);
  expect(preferences.suggestsManager).toBe(false);
  preferences.setScope({ deploymentId: "dep_1", userId: "usr_2" });
  expect(preferences.suggestsManager).toBe(true);
  const reopened = new BrowserPreferences(storage);
  reopened.setScope({ deploymentId: "dep_1", userId: "usr_1" });
  expect(reopened.suggestsManager).toBe(false);
});

it("asks before a chat ends, whether or not it is at work", () => {
  const client = new MockHostClient({ latencyMs: 0 });
  const [first] = client.getSnapshot().tasks!.entries;
  const quiet = { working: 0, needsYou: 0, stalled: 0 };
  const idle = {
    ...first!.thread,
    chat: false,
    doneAt: null,
    status: "idle" as const,
    pendingRequests: 0,
    work: { phase: "none" as const, subagents: 0, commands: 0, tasks: quiet },
  };
  expect(taskDoneQuestion(idle)).toBeNull();
  expect(taskDoneQuestion({ ...idle, pendingRequests: 1 })?.detail).toContain("pending requests");
  expect(
    taskDoneQuestion({ ...idle, work: { ...idle.work, tasks: { ...quiet, stalled: 1 } } })?.detail,
  ).toMatch(/assignments.*messages.*automations/i);
  expect(
    taskDoneQuestion(
      { ...idle, chat: true },
      {
        queued: false,
        automations: [
          {
            id: "paused",
            kind: "schedule",
            name: "Paused",
            taskId: "separate",
            nextFireAt: null,
            paused: true,
            ended: false,
          },
        ],
      },
    )?.detail,
  ).toMatch(/automation tasks.*queued messages.*requests/iu);
  const stopped = taskDoneQuestion({
    ...idle,
    work: { ...idle.work, tasks: { ...quiet, stalled: 1 } },
  });
  expect(stopped?.keep).toBe("Cancel");
  expect(stopped?.title).not.toContain("Stop and");
  expect(taskDoneQuestion({ ...idle, chat: true, title: "Ada" })).toMatchObject({
    title: "Turn off Ada?",
    confirm: "Turn off",
  });
  expect(taskDoneQuestion({ ...idle, status: "running" })?.confirm).toBe("Mark Done");
  expect(taskDoneQuestion({ ...idle, chat: true, doneAt: "2026-12-24T12:00:00.000Z" })).toBeNull();
  client.dispose();
});
