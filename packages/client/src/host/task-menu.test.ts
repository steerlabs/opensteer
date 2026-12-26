import { expect, it } from "vitest";
import { taskMenuRows } from "./task-menu.js";

const compact = async () => undefined;
const everything = {
  chat: null,
  done: false,
  find: true,
  rename: true,
  fullness: "Conversation 27% full",
  compact,
};
const labels = (over: Partial<Parameters<typeof taskMenuRows>[0]>) =>
  taskMenuRows({ ...everything, ...over }).map(({ label }) => label);

it("offers what can be done with a task, most used first", () => {
  expect(labels({})).toEqual(["Mark Done", "Rename…", "Find…", "Compact"]);
  expect(labels({ done: true })[0]).toBe("Reopen");
});

it("leaves out what the task or the screen has no use for", () => {
  expect(
    taskMenuRows({
      chat: null,
      done: null,
      find: true,
      rename: false,
      fullness: null,
      compact: null,
    }),
  ).toEqual([{ id: "find", label: "Find…" }]);
  // The bar has its own Find; the engine can't summarize when asked, but how full it is stands.
  expect(labels({ find: false, compact: null })).toEqual([
    "Mark Done",
    "Rename…",
    "Conversation 27% full",
  ]);
});

it("opens with a chat's work log, or the way back, and ends with turning it off", () => {
  const chat = { whole: false };
  expect(labels({ chat })).toEqual(["Work log", "Rename…", "Find…", "Compact", "Turn off…"]);
  expect(labels({ chat: { whole: true } })[0]).toBe("Back to chat");
  expect(taskMenuRows({ ...everything, chat })[0]).toMatchObject({ whole: true });
  // Turned off, it is reopened as any task is.
  expect(labels({ chat, done: true }).slice(0, 2)).toEqual(["Work log", "Reopen"]);
});
