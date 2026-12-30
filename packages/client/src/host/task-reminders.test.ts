import { afterEach, expect, it } from "vitest";
import {
  createCustomReminderDraft,
  customReminderZoneMessage,
  editCustomReminderDraft,
  isIndefiniteReminder,
  parseLocalReminderTime,
  reminderChoices,
  reminderTime,
  reminderTimeInZone,
  reminderTimeZoneLabel,
  resolveCustomReminderDraft,
  updateCustomReminderDraft,
} from "./task-reminders.js";

const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process!.env;
const previousTz = env.TZ;

afterEach(() => {
  if (previousTz === undefined) delete env.TZ;
  else env.TZ = previousTz;
});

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
  expect(isIndefiniteReminder(choices.at(-1)!.until)).toBe(true);
});

it("skips past choices and coalesces Monday with tomorrow and the evening with a duration", () => {
  expect(reminderChoices(new Date(2026, 11, 20, 17, 0, 11))).toHaveLength(4);
  expect(reminderChoices(new Date(2026, 11, 20, 19))).toHaveLength(4);
});

it("detects LA <-> NY zone changes on custom drafts without silently shifting instants", () => {
  // NY -> LA (westward): 9:00 AM EST = 14:00Z, 9:00 AM PST = 17:00Z
  env.TZ = "America/New_York";
  const nyDraft = updateCustomReminderDraft("2027-01-12T09:00");
  expect(nyDraft.timeZone).toBe("America/New_York");
  expect(nyDraft.enteredUntil).toBe("2027-01-12T14:00:00.000Z");

  env.TZ = "America/Los_Angeles";
  const westward = resolveCustomReminderDraft(nyDraft, new Date("2027-01-12T13:30:00.000Z"));
  expect(westward).toEqual({
    kind: "zone-changed",
    enteredTimeZone: "America/New_York",
    currentTimeZone: "America/Los_Angeles",
    originalUntil: "2027-01-12T14:00:00.000Z",
    originalAhead: true,
    currentUntil: "2027-01-12T17:00:00.000Z",
    currentAhead: true,
  });
  if (westward.kind !== "zone-changed") throw new Error("Expected zone-changed");
  expect(customReminderZoneMessage(westward, new Date("2027-01-12T13:30:00.000Z"))).toContain(
    "America/New_York (EST)",
  );
  expect(reminderTimeInZone(westward.originalUntil!, "America/Los_Angeles")).toContain("6:00 AM");

  // LA -> NY (eastward): 1:00 PM PST = 21:00Z is still future at 2:30 PM EST (19:30Z), while 1:00 PM EST (18:00Z) passed.
  const laDraft = updateCustomReminderDraft("2027-01-12 13:00");
  expect(laDraft.enteredUntil).toBe("2027-01-12T21:00:00.000Z");

  env.TZ = "America/New_York";
  const eastward = resolveCustomReminderDraft(laDraft, new Date("2027-01-12T19:30:00.000Z"));
  expect(eastward).toEqual({
    kind: "zone-changed",
    enteredTimeZone: "America/Los_Angeles",
    currentTimeZone: "America/New_York",
    originalUntil: "2027-01-12T21:00:00.000Z",
    originalAhead: true,
    currentUntil: "2027-01-12T18:00:00.000Z",
    currentAhead: false,
  });
});

it("handles unchanged zone, DST transitions, and invalid dates cleanly", () => {
  env.TZ = "America/New_York";
  // Day before spring-forward targeting post-DST morning (EDT = UTC-4).
  const dstDraft = updateCustomReminderDraft("2027-03-15 09:00");
  expect(dstDraft.enteredUntil).toBe("2027-03-15T13:00:00.000Z");
  expect(resolveCustomReminderDraft(dstDraft, new Date("2027-03-13T18:00:00.000Z"))).toEqual({
    kind: "ready",
    until: "2027-03-15T13:00:00.000Z",
  });
  expect(reminderTimeZoneLabel("America/New_York", new Date("2027-03-15T13:00:00.000Z"))).toBe(
    "America/New_York (EDT)",
  );

  // Fall-back night (25h day): preset choices stay ordered and local.
  const fallBack = reminderChoices(new Date("2027-11-07T04:30:00.000Z")); // 12:30 AM EDT
  expect(fallBack[0]?.label).toContain("In 1 hour");
  expect(fallBack[0]?.until).toBe("2027-11-07T05:30:00.000Z");
  const fallBackTomorrow = fallBack.find((choice) => choice.label.startsWith("Tomorrow · "));
  expect(fallBackTomorrow?.until).toBe("2027-11-08T14:00:00.000Z"); // 9:00 AM EST

  // Spring-forward cross-zone: LA PST (UTC-8) -> NY EDT (UTC-4) on Mar 14 morning.
  env.TZ = "America/Los_Angeles";
  const laDstDraft = updateCustomReminderDraft("2027-03-14 10:00"); // 10:00 AM PDT = 17:00Z
  env.TZ = "America/New_York";
  const crossDst = resolveCustomReminderDraft(laDstDraft, new Date("2027-03-14T08:30:00.000Z"));
  expect(crossDst.kind).toBe("zone-changed");
  if (crossDst.kind === "zone-changed") {
    expect(crossDst.originalUntil).toBe("2027-03-14T17:00:00.000Z");
    expect(crossDst.currentUntil).toBe("2027-03-14T14:00:00.000Z");
  }

  // Invalid calendar date rejected.
  expect(parseLocalReminderTime("2027-02-30 09:00")).toBeNull();
  expect(
    resolveCustomReminderDraft(
      updateCustomReminderDraft("2027-02-30 09:00"),
      new Date("2027-01-12T13:00:00.000Z"),
    ),
  ).toEqual({ kind: "invalid" });
});

it("keeps the shown zone across pre-redraw typing and second keystrokes in both directions", () => {
  // Opened blank in NY, flew to LA before redraw; keystroke 1 is incomplete, keystroke 2 completes it.
  env.TZ = "America/New_York";
  const initial = createCustomReminderDraft();
  env.TZ = "America/Los_Angeles";
  const first = editCustomReminderDraft(initial, "2027-01-12 09:0", "America/New_York");
  expect(first).toEqual({
    value: "2027-01-12 09:0",
    timeZone: "America/New_York",
    enteredUntil: null,
  });
  // After keystroke 1 re-renders in LA, keystroke 2 still preserves NY until explicit resolution.
  const second = editCustomReminderDraft(first, "2027-01-12 09:15", "America/Los_Angeles");
  expect(second).toEqual({
    value: "2027-01-12 09:15",
    timeZone: "America/New_York",
    enteredUntil: "2027-01-12T14:15:00.000Z",
  });
  expect(resolveCustomReminderDraft(second, new Date("2027-01-12T13:30:00.000Z"))).toEqual({
    kind: "zone-changed",
    enteredTimeZone: "America/New_York",
    currentTimeZone: "America/Los_Angeles",
    originalUntil: "2027-01-12T14:15:00.000Z",
    originalAhead: true,
    currentUntil: "2027-01-12T17:15:00.000Z",
    currentAhead: true,
  });

  // Clearing back to empty adopts the redrawn zone.
  const cleared = editCustomReminderDraft(second, "", "America/Los_Angeles");
  expect(cleared).toEqual({ value: "", timeZone: "America/Los_Angeles", enteredUntil: null });
  const freshInLa = editCustomReminderDraft(cleared, "2027-01-12 09:15", "America/Los_Angeles");
  expect(resolveCustomReminderDraft(freshInLa, new Date("2027-01-12T13:30:00.000Z"))).toEqual({
    kind: "ready",
    until: "2027-01-12T17:15:00.000Z",
  });

  // Reverse direction (LA -> NY): typing in shown LA zone parses in LA even when runtime is already NY.
  env.TZ = "America/New_York";
  const east = editCustomReminderDraft(
    createCustomReminderDraft("America/Los_Angeles"),
    "2027-01-12T13:15",
    "America/Los_Angeles",
  );
  expect(east.enteredUntil).toBe("2027-01-12T21:15:00.000Z");
  expect(resolveCustomReminderDraft(east, new Date("2027-01-12T19:30:00.000Z"))).toEqual({
    kind: "zone-changed",
    enteredTimeZone: "America/Los_Angeles",
    currentTimeZone: "America/New_York",
    originalUntil: "2027-01-12T21:15:00.000Z",
    originalAhead: true,
    currentUntil: "2027-01-12T18:15:00.000Z",
    currentAhead: false,
  });
});

it.each(["2027-10-31 01:", "2027-10-31T01:"])(
  "keeps the first London occurrence when editing %s30 after travel",
  (prefix) => {
    env.TZ = "Europe/London";
    const original = updateCustomReminderDraft(prefix + "30");
    expect(original.enteredUntil).toBe("2027-10-31T00:30:00.000Z");

    env.TZ = "America/New_York";
    const now = new Date("2027-10-29T17:00:00Z");
    const untouched = resolveCustomReminderDraft(original, now);
    expect(untouched).toMatchObject({
      kind: "zone-changed",
      originalUntil: original.enteredUntil,
      currentUntil: "2027-10-31T05:30:00.000Z",
    });

    // Phone typing passes through an incomplete minute. Web sends the full value.
    const draft = prefix.includes("T")
      ? original
      : editCustomReminderDraft(original, prefix + "3", env.TZ);
    const edited = editCustomReminderDraft(draft, prefix + "31", env.TZ);
    expect(resolveCustomReminderDraft(edited, now)).toMatchObject({
      kind: "zone-changed",
      originalUntil: "2027-10-31T00:31:00.000Z",
      currentUntil: "2027-10-31T05:31:00.000Z",
    });
    const restored = editCustomReminderDraft(edited, prefix + "30", env.TZ);
    expect(resolveCustomReminderDraft(restored, now)).toEqual(untouched);
  },
);
