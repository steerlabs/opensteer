import { expect, it } from "vitest";
import { reminderChoices, reminderTime } from "./task-reminders.js";

it("offers T3's local evening, morning and Monday choices in time order", () => {
  const now = new Date(2026, 11, 22, 14);
  const choices = reminderChoices(now);
  expect(choices.map(({ label }) => label.split(" · ")[0])).toEqual([
    "In 1 hour",
    "In 3 hours",
    "This evening",
    "Tomorrow",
    "Next week",
    "Indefinitely",
  ]);
  expect(new Date(choices[4]!.until).getDay()).toBe(1);
  expect(new Date(choices[4]!.until).getHours()).toBe(9);
  expect(reminderTime(choices.at(-1)!.until)).toBe("Indefinitely");
});

it("skips past choices and coalesces Monday with tomorrow and the evening with a duration", () => {
  expect(reminderChoices(new Date(2026, 11, 20, 17, 0, 11))).toHaveLength(4);
  expect(reminderChoices(new Date(2026, 11, 20, 19))).toHaveLength(4);
});
