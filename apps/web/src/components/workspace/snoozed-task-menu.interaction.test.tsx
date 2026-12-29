// @vitest-environment happy-dom
import { act } from "react";
import { describe, expect, it } from "vitest";
import { listItemRows, taskList, type HostSnapshot } from "@opensteer/client/host";
import { element, mount } from "./workspace.interaction.test-support.js";

describe("snoozed task actions", () => {
  it("offers no pin, group, or arrange actions on a snoozed task", async () => {
    const snoozedUntil = "2028-01-06T08:30:00.000Z";
    let snoozedId = "";
    let lastSource: HostSnapshot | null = null;
    let shown: HostSnapshot | null = null;
    await mount("/", {
      hostClient: (source) => {
        const picked = listItemRows(taskList(source.getSnapshot()).items).find(
          (entry) => !entry.done && !entry.chat,
        );
        if (!picked) throw new Error("The mock lists no open task");
        snoozedId = picked.threadId;
        const withSnooze = <T extends { readonly thread: HostSnapshot["threads"][number] }>(
          entry: T,
        ): T =>
          entry.thread.id === snoozedId
            ? { ...entry, thread: { ...entry.thread, snoozedUntil } }
            : entry;
        return new Proxy(source, {
          get(target, name) {
            if (name === "getSnapshot")
              return () => {
                const current = target.getSnapshot();
                if (lastSource !== current) {
                  lastSource = current;
                  shown = {
                    ...current,
                    tasks: current.tasks
                      ? { ...current.tasks, entries: current.tasks.entries.map(withSnooze) }
                      : null,
                    activeTasks: current.activeTasks.map(withSnooze),
                    threads: current.threads.map((thread) =>
                      thread.id === snoozedId ? { ...thread, snoozedUntil } : thread,
                    ),
                  };
                }
                return shown!;
              };
            const value = Reflect.get(target, name);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    });
    const snoozedRow = element<HTMLElement>(`.side-task[data-thread-id="${snoozedId}"]`);
    await act(async () =>
      snoozedRow.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 10,
          clientY: 10,
        }),
      ),
    );
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map(
      (item) => item.textContent?.trim() ?? "",
    );
    expect(items).toContain("Wake now");
    expect(items).not.toContain("Arrange tasks…");
    expect(document.querySelector('[data-action="pin"]')).toBeNull();
    expect(document.querySelector("[data-submenu]")).toBeNull();
    expect(element(".side-task__main", snoozedRow).getAttribute("draggable")).toBeNull();
  });
});
