// @vitest-environment happy-dom
import { countRenders } from "./render-count.test-support.js";
import { act } from "react";
import { expect, it, vi } from "vitest";
import { placeList } from "@opensteer/client/host";
import {
  client,
  click,
  element,
  goTo,
  isMockPage,
  mount,
  settle,
  tabSearch,
} from "./workspace/workspace.interaction.test-support.js";

function drawn(
  counts: ReadonlyMap<string, ReadonlyMap<string, number>>,
  component: string,
  keys: readonly string[],
): readonly string[] {
  const byKey = counts.get(component);
  return keys.filter((key) => (byKey?.get(key) ?? 0) > 0);
}

it("a streamed reply redraws only its own task's row and the tabs it is in", async () => {
  await mount("/");
  // The seeded world stops moving on its own, so the reply is the only thing that changes.
  act(() => void client.scriptPlaces());
  await settle(100);
  const tasks = [...document.querySelectorAll<HTMLElement>(".side-task[data-thread-id]")].map(
    (row) => row.dataset.threadId!,
  );
  const tabs = [...document.querySelectorAll<HTMLElement>(".side-tab[data-place-key]")].map(
    (row) => row.dataset.placeKey!,
  );
  const busy = new Set(client.getSnapshot().runQueue.map((run) => run.threadId));
  const threadId = tasks.find((id) => !busy.has(id));
  expect(threadId, "an idle task to reply in").toBeDefined();
  expect(tasks.length).toBeGreaterThan(3);
  expect(tabs.length).toBeGreaterThan(3);
  const counts = await countRenders(async () => {
    // The mock answers once the whole scripted reply has streamed into the task.
    await act(async () => {
      await client.dispatch({
        content: [{ type: "text", text: "Tidy the notes" }],
        delivery: "queue",
        idempotencyKey: "sidebar-redraws-1",
        threadId: threadId!,
        type: "thread.sendMessage",
      });
    });
  });
  const holding = new Set<string>(
    placeList(client.getSnapshot())
      .filter((place) =>
        place.occupants.some(({ owner }) => owner.kind === "task" && owner.threadId === threadId),
      )
      .map((place) => place.key),
  );
  expect(drawn(counts, "TaskRowItem", [threadId!]), "the replying task's row").toEqual([threadId]);
  expect(
    drawn(
      counts,
      "TaskRowItem",
      tasks.filter((id) => id !== threadId),
    ),
    "other tasks' rows",
  ).toEqual([]);
  expect(
    drawn(
      counts,
      "TabRow",
      tabs.filter((key) => !holding.has(key)),
    ),
    "tab rows the task is not in",
  ).toEqual([]);
});

it("updates memoized TaskRowItem link hrefs when switching tabs or toggling Talk and Work", async () => {
  const [first, second] = placeList(client.getSnapshot()).filter(isMockPage);
  expect(first && second, "two pages to switch between").toBeTruthy();
  await mount(`/${tabSearch(first!)}`);
  const taskLink = () => element<HTMLAnchorElement>(".side-task[data-thread-id] .side-task__main");
  const initialHref = taskLink().getAttribute("href") ?? "";
  expect(initialHref).toContain(`panel=browser`);
  expect(initialHref).toContain(`tab=${first!.key}`);

  await click(element(`.side-tab[data-place-key="${second!.key}"] .side-tab__main`));
  const secondHref = taskLink().getAttribute("href") ?? "";
  expect(secondHref).toContain(`tab=${second!.key}`);
  expect(secondHref).not.toContain(`tab=${first!.key}`);

  // Leaving Work mode (Talk only) clears the place query from every TaskRowItem href.
  await act(async () => goTo!("/"));
  const talkHref = taskLink().getAttribute("href") ?? "";
  expect(talkHref).not.toContain("panel=browser");
  expect(talkHref).not.toContain("tab=");

  // Re-entering Work mode restores the active tab query on every TaskRowItem href.
  await click(element(`.side-tab[data-place-key="${first!.key}"] .side-tab__main`));
  const backToWorkHref = taskLink().getAttribute("href") ?? "";
  expect(backToWorkHref).toContain(`panel=browser`);
  expect(backToWorkHref).toContain(`tab=${first!.key}`);
});

it("a task the pointer rests on is read before it is pressed, and crossing the list reads none", async () => {
  await mount("/");
  act(() => void client.scriptPlaces());
  await settle(100);
  const rows = [...document.querySelectorAll<HTMLElement>(".side-task[data-thread-id]")];
  expect(rows.length).toBeGreaterThan(2);
  const read = vi.fn();
  Object.assign(client, { prefetchThread: read });
  const point = (row: HTMLElement, type: "pointerover" | "pointerout") =>
    act(
      () => void row.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "mouse" })),
    );
  point(rows[0]!, "pointerover");
  point(rows[0]!, "pointerout");
  point(rows[1]!, "pointerover");
  expect(read).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(read).toHaveBeenCalledExactlyOnceWith(rows[1]!.dataset.threadId));
});

it("scrolling a task link by touch never prefetches it", async () => {
  await mount("/");
  act(() => void client.scriptPlaces());
  await settle(100);
  const row = element(".side-task[data-thread-id] .side-task__main:not([aria-current])");
  const read = vi.fn();
  Object.assign(client, { prefetchThread: read });
  for (const type of ["pointerover", "pointerdown", "pointercancel", "pointerout"]) {
    act(
      () =>
        void row.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            pointerType: "touch",
            button: 0,
            isPrimary: true,
          }),
        ),
    );
  }
  await settle(100);
  expect(read).not.toHaveBeenCalled();
});
