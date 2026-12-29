// @vitest-environment happy-dom
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { heldThread, taskDoneLabel, taskList, taskUnderWay } from "@opensteer/client/host";

import { click, client, element, mount, until } from "./workspace.interaction.test-support.js";

async function goOfflineAndHold() {
  vi.spyOn(client, "openConnection").mockReturnValue(new Promise(() => undefined));
  await act(async () => client.goOffline());
  await until("The client never left ready", () =>
    expect(client.connection.getSnapshot().phase).not.toBe("ready"),
  );
}

async function idleDoableTask() {
  return until("The sidebar never listed an idle doable task", () => {
    const snapshot = client.getSnapshot();
    const row = taskList(snapshot).open.find((item) => {
      if (!item.canBeDone || item.done || item.chat) return false;
      const thread = heldThread(snapshot, item.threadId);
      return thread !== null && !taskUnderWay(thread);
    });
    expect(row).toBeDefined();
    element(`[aria-label="Mark Done: ${row!.title}"]`);
    return { row: row!, thread: heldThread(snapshot, row!.threadId)! };
  });
}

describe("marking tasks Done or reopening them while Home is out of reach", () => {
  it("shows a failure pop-up when Mark Done is clicked while offline", async () => {
    await mount("/", { mock: { automations: "absent" } });
    const { row } = await idleDoableTask();
    const setDone = vi.spyOn(client, "setTaskDone");

    await goOfflineAndHold();
    await click(element(`[aria-label="Mark Done: ${row.title}"]`));

    const popUp = await until("Mark Done while offline never showed a failure pop-up", () =>
      element(".pop-up--failed"),
    );
    expect(popUp.textContent).toContain("Mac mini is asleep");
    expect(setDone).not.toHaveBeenCalled();
    expect(heldThread(client.getSnapshot(), row.threadId)?.doneAt).toBeNull();
  });

  it("shows a failure pop-up when Reopen is clicked while offline", async () => {
    await mount("/", { mock: { automations: "absent" } });
    const { row } = await idleDoableTask();
    await act(async () => void (await client.setTaskDone(row.threadId, true)));
    await click(element(".side-view-pick"));
    const doneOption = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
      (item) => item.textContent?.startsWith("Done"),
    );
    if (!doneOption) throw new Error("No Done view option");
    await click(doneOption);
    await until("Done never listed the task", () => element(`[aria-label="Reopen: ${row.title}"]`));
    const setDone = vi.spyOn(client, "setTaskDone");

    await goOfflineAndHold();
    await click(element(`[aria-label="Reopen: ${row.title}"]`));

    const popUp = await until("Reopen while offline never showed a failure pop-up", () =>
      element(".pop-up--failed"),
    );
    expect(popUp.textContent).toContain("Mac mini is asleep");
    expect(setDone).not.toHaveBeenCalled();
    expect(heldThread(client.getSnapshot(), row.threadId)?.doneAt).not.toBeNull();
  });

  it("uses chat wording when turning off a chat while offline", async () => {
    await mount("/", { mock: { automations: "absent" } });
    const { thread } = await idleDoableTask();
    await act(async () => {
      await client.dispatch({
        type: "thread.chat.set",
        threadId: thread.id,
        chat: true,
        idempotencyKey: `chat:${thread.id}`,
      });
      await client.renameThread(thread.id, "Ada");
    });
    const chatMain = await until("The chat row never appeared", () =>
      element(`.side-task[data-thread-id="${thread.id}"] .side-task__main`),
    );
    const setDone = vi.spyOn(client, "setTaskDone");

    await goOfflineAndHold();
    await act(async () => {
      chatMain.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ContextMenu" }),
      );
    });
    const turnOffLabel = taskDoneLabel({ chat: true, done: false });
    const turnOff = [...document.querySelectorAll<HTMLButtonElement>(".picker__row")].find(
      (item) => item.textContent === turnOffLabel,
    );
    if (!turnOff) throw new Error(`The chat menu offers no ${turnOffLabel}.`);
    await click(turnOff);

    const popUp = await until("Turn off while offline never showed a failure pop-up", () =>
      element(".pop-up--failed"),
    );
    expect(popUp.textContent).toContain("Mac mini is asleep");
    expect(setDone).not.toHaveBeenCalled();
    expect(heldThread(client.getSnapshot(), thread.id)?.doneAt).toBeNull();
  });
});
