// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import { hostMessageOutbox, taskList } from "@opensteer/client/host";
import { pointTasks } from "@opensteer/client/composer-shelf";
import type { DesktopPointEvent, OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import {
  click,
  client,
  deferred,
  goTo,
  history,
  mount,
  watchStarts,
  write,
} from "../workspace/workspace.interaction.test-support.js";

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

async function pick(inWorkspace = false, crop: Crop = picture) {
  expect(receive).toBeDefined();
  await act(async () =>
    receive!(
      {
        generation: crypto.randomUUID(),
        crop,
        inWorkspace,
      },
      show,
      fit,
    ),
  );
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

const card = () => document.querySelector<HTMLElement>(".point-composer .point-card")!;
const footer = () => card().querySelector<HTMLElement>(".point-footer")!;
const sheet = () => card().querySelector<HTMLElement>(".point-sheet-slot > .point-sheet");
const send = () => card().querySelector<HTMLButtonElement>(".composer__send")!;
const destination = () => card().querySelector<HTMLButtonElement>(".point-destination")!;

function snoozeFirstPersonalTask(source: typeof client) {
  const entry = source
    .getSnapshot()
    .tasks!.entries.find(
      ({ thread }) =>
        thread.purpose === "task" &&
        thread.doneAt === null &&
        !thread.chat &&
        !thread.originConnectionId &&
        thread.status !== "archived",
    )!;
  entry.thread.snoozedUntil = "2028-01-06T08:30:00.000Z";
  return { id: entry.thread.id, title: entry.thread.title };
}

it("starts on New task when Point opens in the workspace while viewing a Done task", async () => {
  await mount("/", { shell });
  const task = pointTasks(taskList(client.getSnapshot()))[0]!;
  const donePath = "/tasks/" + encodeURIComponent(task.threadId);
  await act(async () => {
    await client.setTaskDone(task.threadId, true);
    await goTo!(donePath);
  });
  const create = watchStarts();
  const field = await pick(true);
  expect(destination().getAttribute("aria-label")).toBe("Send to: New task");
  expect(card().querySelector(".composer-notice")).toBeNull();
  expect(footer().querySelector(".exec-controls")).not.toBeNull();
  await write(field, "Look into this");
  expect(send().disabled).toBe(false);
  expect(send().getAttribute("aria-label")).toBe("Ask");
  await submit(field);
  expect(create).toHaveBeenCalledTimes(1);
  expect(history.at(-1)!.path).toMatch(/^\/tasks\//);
  expect(history.at(-1)!.path).not.toBe(donePath);
});

it("offers snoozed personal tasks in Send to and lets Point reply to them", async () => {
  let snoozed = { id: "", title: "" };
  await mount(
    (source) => {
      snoozed = snoozeFirstPersonalTask(source);
      return "/";
    },
    { shell },
  );
  expect(taskList(client.getSnapshot()).snoozed.some((row) => row.threadId === snoozed.id)).toBe(
    true,
  );
  const enqueue = vi.spyOn(hostMessageOutbox(client)!, "enqueue");
  const field = await pick();
  await click(destination());
  const section = sheet()!.querySelector<HTMLElement>('[role="group"][aria-label="Snoozed"]');
  expect(section).not.toBeNull();
  const row = [...section!.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
    (candidate) => candidate.title === snoozed.title,
  );
  expect(row).toBeDefined();
  await click(row!);
  expect(destination().getAttribute("aria-label")).toBe(`Send to: ${snoozed.title}`);
  expect(card().querySelector(".composer-notice")).toBeNull();
  await write(field, "Add this before it wakes");
  expect(send().disabled).toBe(false);
  await submit(field);
  expect(enqueue).toHaveBeenCalledOnce();
  expect(enqueue.mock.calls[0]![0]).toMatchObject({ threadId: snoozed.id });
});

it("keeps an open snoozed personal task as the destination when Point opens in the workspace", async () => {
  let snoozed = { id: "", title: "" };
  await mount(
    (source) => {
      snoozed = snoozeFirstPersonalTask(source);
      return "/tasks/" + encodeURIComponent(snoozed.id);
    },
    { shell },
  );
  const field = await pick(true);
  expect(destination().getAttribute("aria-label")).toBe(`Send to: ${snoozed.title}`);
  expect(card().querySelector(".composer-notice")).toBeNull();
  await write(field, "Still relevant");
  expect(send().disabled).toBe(false);
});
