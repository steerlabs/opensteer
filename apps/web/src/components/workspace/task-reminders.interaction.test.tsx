// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  listItemRows,
  reminderTime,
  taskList,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { element, mount } from "./workspace.interaction.test-support.js";

const previousTz = process.env.TZ;

afterEach(() => {
  vi.useRealTimers();
  if (previousTz === undefined) delete process.env.TZ;
  else process.env.TZ = previousTz;
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
});

function setZone(timeZone: string) {
  process.env.TZ = timeZone;
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

async function mountWithReminderSpy(options?: { readonly snoozedUntil?: string }) {
  let targetThreadId = "";
  const dispatched: Array<{ readonly threadId: string; readonly until: string | null }> = [];
  let lastSource: HostSnapshot | null = null;
  let shown: HostSnapshot | null = null;

  await mount("/", {
    hostClient: (source: HostClient) => {
      const picked = listItemRows(taskList(source.getSnapshot()).items).find(
        (entry) => !entry.done && !entry.chat && !entry.snoozedUntil,
      );
      if (!picked) throw new Error("The mock lists no open task");
      targetThreadId = picked.threadId;
      const withSnooze = <T extends { readonly thread: HostSnapshot["threads"][number] }>(
        entry: T,
      ): T =>
        options?.snoozedUntil && entry.thread.id === targetThreadId
          ? { ...entry, thread: { ...entry.thread, snoozedUntil: options.snoozedUntil } }
          : entry;
      return new Proxy(source, {
        get(target, name) {
          if (name === "getSnapshot") {
            return () => {
              const current = target.getSnapshot();
              if (lastSource !== current) {
                lastSource = current;
                shown = options?.snoozedUntil
                  ? {
                      ...current,
                      tasks: current.tasks
                        ? { ...current.tasks, entries: current.tasks.entries.map(withSnooze) }
                        : null,
                      activeTasks: current.activeTasks.map(withSnooze),
                      threads: current.threads.map((thread) =>
                        thread.id === targetThreadId
                          ? { ...thread, snoozedUntil: options.snoozedUntil }
                          : thread,
                      ),
                    }
                  : current;
              }
              return shown!;
            };
          }
          if (name === "dispatch") {
            return (command: unknown) => {
              if (
                typeof command === "object" &&
                command !== null &&
                "type" in command &&
                command.type === "thread.reminder" &&
                "threadId" in command &&
                "until" in command
              ) {
                dispatched.push({
                  threadId: String(command.threadId),
                  until: command.until === null ? null : String(command.until),
                });
              }
              return target.dispatch(command as never);
            };
          }
          const value = Reflect.get(target, name);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  });

  return { targetThreadId, dispatched };
}

async function openRemindMenu(threadId: string) {
  const row = element<HTMLElement>(`.side-task[data-thread-id="${threadId}"]`);
  await act(async () => {
    row.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 10,
        clientY: 10,
      }),
    );
  });
  const remindButton = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (item) => item.textContent?.trim() === "Remind me…",
  );
  if (!remindButton) throw new Error("Remind me… menu item not found");
  await act(async () => {
    remindButton.click();
  });
}

function popover(): HTMLElement {
  const node = document.querySelector<HTMLElement>('[aria-label="Remind me"]');
  if (!node) throw new Error("Remind me popover not found");
  return node;
}

describe("web task reminders across time zone travel", () => {
  it("prevents silent +3h shift on NY -> LA flight, shows active zone, and offers recovery", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setZone("America/New_York");
    vi.setSystemTime(new Date("2027-01-12T13:00:00.000Z")); // 8:00 AM EST

    const { targetThreadId, dispatched } = await mountWithReminderSpy();
    await openRemindMenu(targetThreadId);

    expect(popover().textContent).toContain("America/New_York");
    expect(popover().textContent).toContain("EST");

    const input = popover().querySelector<HTMLInputElement>(
      'input[aria-label="Custom date and time"]',
    )!;
    await act(async () => {
      setInputValue(input, "2027-01-12T09:00");
    });

    // Fly NY -> LA before clicking Set.
    setZone("America/Los_Angeles");
    vi.setSystemTime(new Date("2027-01-12T13:30:00.000Z")); // 5:30 AM PST

    const submit = popover().querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => {
      submit.click();
    });

    // Must not silently schedule 9:00 AM LA (17:00Z).
    expect(dispatched).toEqual([]);
    expect(popover().textContent).toContain("America/Los_Angeles");
    expect(popover().textContent).toContain("PST");

    // Recovery: Keep original preserves the exact 9:00 AM EST instant (14:00Z = 6:00 AM PST).
    const keepButton = [...popover().querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes("Keep original"),
    );
    expect(keepButton).toBeDefined();
    expect(keepButton!.textContent).toContain("6:00 AM");
    await act(async () => {
      keepButton!.click();
    });

    expect(dispatched).toEqual([{ threadId: targetThreadId, until: "2027-01-12T14:00:00.000Z" }]);
  });

  it("allows explicit reconfirmation of wall-clock digits in the arrival zone (NY -> LA)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setZone("America/New_York");
    vi.setSystemTime(new Date("2027-01-12T13:00:00.000Z"));

    const { targetThreadId, dispatched } = await mountWithReminderSpy();
    await openRemindMenu(targetThreadId);

    const input = popover().querySelector<HTMLInputElement>(
      'input[aria-label="Custom date and time"]',
    )!;
    await act(async () => {
      setInputValue(input, "2027-01-12T09:00");
    });

    setZone("America/Los_Angeles");
    vi.setSystemTime(new Date("2027-01-12T13:30:00.000Z"));
    await act(async () => {
      popover().querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });
    expect(dispatched).toEqual([]);

    const useArrival = [...popover().querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.startsWith("Use ") && btn.textContent.includes("9:00 AM"),
    );
    expect(useArrival).toBeDefined();
    await act(async () => {
      useArrival!.click();
    });

    expect(dispatched).toEqual([{ threadId: targetThreadId, until: "2027-01-12T17:00:00.000Z" }]);
  });

  it("does not falsely reject a future time on LA -> NY flight and preserves the original instant", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setZone("America/Los_Angeles");
    vi.setSystemTime(new Date("2027-01-12T17:00:00.000Z")); // 9:00 AM PST

    const { targetThreadId, dispatched } = await mountWithReminderSpy();
    await openRemindMenu(targetThreadId);

    const input = popover().querySelector<HTMLInputElement>(
      'input[aria-label="Custom date and time"]',
    )!;
    await act(async () => {
      // 1:00 PM PST = 21:00Z (4:00 PM EST)
      setInputValue(input, "2027-01-12T13:00");
    });

    // Fly LA -> NY and arrive at 2:30 PM EST (19:30Z): 1:00 PM EST is past, 1:00 PM PST (4:00 PM EST) is future!
    setZone("America/New_York");
    vi.setSystemTime(new Date("2027-01-12T19:30:00.000Z"));

    await act(async () => {
      popover().querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });

    expect(dispatched).toEqual([]);
    expect(popover().textContent).not.toContain("Choose a time that is still to come.");
    const keepButton = [...popover().querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes("Keep original"),
    );
    expect(keepButton).toBeDefined();
    expect(keepButton!.textContent).toContain("4:00 PM");
    await act(async () => {
      keepButton!.click();
    });

    expect(dispatched).toEqual([{ threadId: targetThreadId, until: "2027-01-12T21:00:00.000Z" }]);
  });

  it("recomputes preset labels and choices on resume and guards stale preset clicks across a flight", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setZone("America/New_York");
    vi.setSystemTime(new Date("2027-01-12T15:00:00.000Z")); // 10:00 AM EST

    const { targetThreadId, dispatched } = await mountWithReminderSpy();
    await openRemindMenu(targetThreadId);

    // Fly NY -> LA without a resume event yet: tapping stale "Tomorrow · 9:00 AM" must NOT dispatch 14:00Z (6 AM LA).
    setZone("America/Los_Angeles");
    const staleTomorrow = [
      ...popover().querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ].find((btn) => btn.textContent?.startsWith("Tomorrow · "));
    expect(staleTomorrow).toBeDefined();

    await act(async () => {
      staleTomorrow!.click();
    });
    expect(dispatched).toEqual([]);
    expect(popover().textContent).toContain("America/Los_Angeles");

    // Refreshed preset labels and choices now agree in LA (Tomorrow · 9:00 AM -> 17:00Z).
    const freshTomorrow = [
      ...popover().querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ].find((btn) => btn.textContent?.startsWith("Tomorrow · "));
    expect(freshTomorrow?.textContent).toContain("9:00 AM");
    await act(async () => {
      freshTomorrow!.click();
    });

    expect(dispatched).toEqual([{ threadId: targetThreadId, until: "2027-01-13T17:00:00.000Z" }]);
  });

  it("updates preset choices automatically on visibility resume after flying LA -> NY", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setZone("America/Los_Angeles");
    vi.setSystemTime(new Date("2027-01-12T17:00:00.000Z")); // 9:00 AM PST

    const { targetThreadId, dispatched } = await mountWithReminderSpy();
    await openRemindMenu(targetThreadId);

    const beforeInOneHour = [
      ...popover().querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ].find((btn) => btn.textContent?.startsWith("In 1 hour · "));
    expect(beforeInOneHour?.textContent).toContain("10:00 AM");

    // Hide tab, fly LA -> NY, resume tab.
    await act(async () => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "hidden",
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    setZone("America/New_York");
    await act(async () => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });

    const afterInOneHour = [
      ...popover().querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ].find((btn) => btn.textContent?.startsWith("In 1 hour · "));
    expect(afterInOneHour?.textContent).toContain("1:00 PM");

    const tomorrow = [...popover().querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      (btn) => btn.textContent?.startsWith("Tomorrow · "),
    );
    await act(async () => {
      tomorrow!.click();
    });
    expect(dispatched).toEqual([{ threadId: targetThreadId, until: "2027-01-13T14:00:00.000Z" }]);
  });

  it("refreshes a snoozed task row's sidebar reminder time after flying without a snapshot update", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setZone("America/New_York");
    vi.setSystemTime(new Date("2027-01-12T13:00:00.000Z"));
    const snoozedUntil = "2027-01-12T14:00:00.000Z";
    const expectedNy = reminderTime(snoozedUntil);

    const { targetThreadId } = await mountWithReminderSpy({ snoozedUntil });
    const row = () => element<HTMLElement>(`.side-task[data-thread-id="${targetThreadId}"]`);
    expect(row().textContent).toContain(expectedNy);

    // Fly NY -> LA and resume tab without any snapshot update.
    await act(async () => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "hidden",
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    setZone("America/Los_Angeles");
    const expectedLa = reminderTime(snoozedUntil);
    expect(expectedLa).not.toBe(expectedNy);

    await act(async () => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(row().textContent).toContain(expectedLa);
    expect(element(".side-task__main", row()).getAttribute("title")).toContain(expectedLa);

    // Fly back LA -> NY and resume via window focus.
    setZone("America/New_York");
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(row().textContent).toContain(expectedNy);
  });

  it("submits custom future times directly without extra confirmation when zone is unchanged and rejects past times", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setZone("America/New_York");
    vi.setSystemTime(new Date("2027-03-13T18:00:00.000Z")); // 1:00 PM EST (day before DST)

    const { targetThreadId, dispatched } = await mountWithReminderSpy();
    await openRemindMenu(targetThreadId);

    const input = popover().querySelector<HTMLInputElement>(
      'input[aria-label="Custom date and time"]',
    )!;
    // Past time still rejected.
    await act(async () => {
      setInputValue(input, "2027-03-13T12:00");
    });
    await act(async () => {
      popover().querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });
    expect(dispatched).toEqual([]);
    expect(popover().textContent).toContain("Choose a time that is still to come.");

    // Future time across DST boundary (2027-03-15 09:00 EDT = 13:00Z) submits directly.
    await act(async () => {
      setInputValue(input, "2027-03-15T09:00");
    });
    expect(popover().textContent).toContain("EDT");
    await act(async () => {
      popover().querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });
    expect(dispatched).toEqual([{ threadId: targetThreadId, until: "2027-03-15T13:00:00.000Z" }]);
  });

  it("keeps the shown departure zone when nudging before redraw after NY -> LA flight, including a second keystroke", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setZone("America/New_York");
    vi.setSystemTime(new Date("2027-01-12T13:00:00.000Z")); // 8:00 AM EST

    const { targetThreadId, dispatched } = await mountWithReminderSpy();
    await openRemindMenu(targetThreadId);

    const input = popover().querySelector<HTMLInputElement>(
      'input[aria-label="Custom date and time"]',
    )!;
    await act(async () => {
      setInputValue(input, "2027-01-12T09:00");
    });

    // Fly NY -> LA before any redraw; header still displays America/New_York (EST).
    setZone("America/Los_Angeles");
    vi.setSystemTime(new Date("2027-01-12T13:30:00.000Z")); // 5:30 AM PST

    // Nudge 1 (pre-redraw) and nudge 2 (post-keystroke-1 render) must both keep NY as anchor zone.
    await act(async () => {
      setInputValue(input, "2027-01-12T09:15");
    });
    await act(async () => {
      setInputValue(input, "2027-01-12T09:20");
    });

    await act(async () => {
      popover().querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });
    expect(dispatched).toEqual([]);

    const keepButton = [...popover().querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes("Keep original"),
    );
    expect(keepButton).toBeDefined();
    expect(keepButton!.textContent).toContain("6:20 AM");
    await act(async () => {
      keepButton!.click();
    });

    expect(dispatched).toEqual([{ threadId: targetThreadId, until: "2027-01-12T14:20:00.000Z" }]);
  });

  it("keeps the shown departure zone when typing from blank before redraw after LA -> NY flight, including a second keystroke", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setZone("America/Los_Angeles");
    vi.setSystemTime(new Date("2027-01-12T17:00:00.000Z")); // 9:00 AM PST

    const { targetThreadId, dispatched } = await mountWithReminderSpy();
    await openRemindMenu(targetThreadId);

    // Leave blank, fly LA -> NY before redraw; screen still shows America/Los_Angeles (PST).
    setZone("America/New_York");
    vi.setSystemTime(new Date("2027-01-12T19:30:00.000Z")); // 2:30 PM EST

    const input = popover().querySelector<HTMLInputElement>(
      'input[aria-label="Custom date and time"]',
    )!;
    await act(async () => {
      setInputValue(input, "2027-01-12T13:00");
    });
    await act(async () => {
      setInputValue(input, "2027-01-12T13:15");
    });

    await act(async () => {
      popover().querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });
    expect(dispatched).toEqual([]);
    expect(popover().textContent).not.toContain("Choose a time that is still to come.");

    const keepButton = [...popover().querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes("Keep original"),
    );
    expect(keepButton).toBeDefined();
    expect(keepButton!.textContent).toContain("4:15 PM");
    await act(async () => {
      keepButton!.click();
    });

    expect(dispatched).toEqual([{ threadId: targetThreadId, until: "2027-01-12T21:15:00.000Z" }]);
  });

  it("preserves the shown zone on web FormData fallback submit before redraw in both directions", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setZone("America/New_York");
    vi.setSystemTime(new Date("2027-01-12T13:00:00.000Z"));

    const west = await mountWithReminderSpy();
    await openRemindMenu(west.targetThreadId);
    const westInput = popover().querySelector<HTMLInputElement>(
      'input[aria-label="Custom date and time"]',
    )!;
    await act(async () => {
      setInputValue(westInput, "2027-01-12T09:00");
    });

    // Fly NY -> LA and mutate DOM input value directly without React onChange, then submit.
    setZone("America/Los_Angeles");
    vi.setSystemTime(new Date("2027-01-12T13:30:00.000Z"));
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(westInput, "2027-01-12T09:15");
      popover()
        .querySelector<HTMLFormElement>("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(west.dispatched).toEqual([]);
    const keepWest = [...popover().querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes("Keep original"),
    );
    expect(keepWest).toBeDefined();
    expect(keepWest!.textContent).toContain("6:15 AM");
    await act(async () => {
      keepWest!.click();
    });
    expect(west.dispatched).toEqual([
      { threadId: west.targetThreadId, until: "2027-01-12T14:15:00.000Z" },
    ]);

    // Reverse direction (LA -> NY) starting blank with DOM value set before redraw.
    setZone("America/Los_Angeles");
    vi.setSystemTime(new Date("2027-01-12T17:00:00.000Z"));
    await openRemindMenu(west.targetThreadId);
    const eastInput = popover().querySelector<HTMLInputElement>(
      'input[aria-label="Custom date and time"]',
    )!;
    setZone("America/New_York");
    vi.setSystemTime(new Date("2027-01-12T19:30:00.000Z"));
    await act(async () => {
      setter?.call(eastInput, "2027-01-12T13:15");
      popover()
        .querySelector<HTMLFormElement>("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(west.dispatched).toHaveLength(1);
    expect(popover().textContent).not.toContain("Choose a time that is still to come.");
    const keepEast = [...popover().querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes("Keep original"),
    );
    expect(keepEast).toBeDefined();
    expect(keepEast!.textContent).toContain("4:15 PM");
    await act(async () => {
      keepEast!.click();
    });
    expect(west.dispatched[1]).toEqual({
      threadId: west.targetThreadId,
      until: "2027-01-12T21:15:00.000Z",
    });
  });

  it("adopts arrival zone without conflict when typing into a blank field after redraw on resume", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setZone("America/New_York");
    vi.setSystemTime(new Date("2027-01-12T13:00:00.000Z"));

    const { targetThreadId, dispatched } = await mountWithReminderSpy();
    await openRemindMenu(targetThreadId);

    // Hide, fly NY -> LA, and resume so header visibly shows America/Los_Angeles before typing.
    await act(async () => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "hidden",
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    setZone("America/Los_Angeles");
    vi.setSystemTime(new Date("2027-01-12T13:30:00.000Z"));
    await act(async () => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(popover().textContent).toContain("America/Los_Angeles");

    const input = popover().querySelector<HTMLInputElement>(
      'input[aria-label="Custom date and time"]',
    )!;
    await act(async () => {
      setInputValue(input, "2027-01-12T09:00");
    });
    await act(async () => {
      popover().querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });

    expect(dispatched).toEqual([{ threadId: targetThreadId, until: "2027-01-12T17:00:00.000Z" }]);
  });
});
