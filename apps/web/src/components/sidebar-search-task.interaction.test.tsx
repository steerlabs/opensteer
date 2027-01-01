// @vitest-environment happy-dom
import { mockAgentWorkAgents } from "@opensteer/client/mock";
import { createId } from "@opensteer/core";
import { act } from "react";
import { expect, it, vi } from "vitest";
import {
  click,
  element,
  history,
  mount,
  pressEnter,
  typeInto,
} from "./workspace/workspace.interaction.test-support.js";

it.each(["before", "after"])(
  "opens the chosen earlier task when Show more finishes %s Enter",
  async (when) => {
    const page = Promise.withResolvers<void>();
    const query = "Solstice";
    let chosen = "";
    const search = vi.fn();
    await mount((host) => {
      const recent = host.getSnapshot();
      const hit = (title: string) => ({
        title,
        threadId: host.mockStartedTask(mockAgentWorkAgents.working, title),
        messageId: createId("message"),
        excerpt: "All done.",
        byTitle: true,
      });
      const older = hit(query);
      const newer = hit("Plan for Solstice");
      chosen = older.threadId;
      search.mockResolvedValue({ ok: true, data: { matches: [newer, older] } });
      Object.defineProperty(host.rpc, "tasks.search", { value: search });

      const full = host.getSnapshot();
      const tasks = recent.tasks!;
      const read = vi.spyOn(host, "getSnapshot").mockReturnValue({
        ...recent,
        tasks: { ...tasks, window: { ...tasks.window, hasMore: true, nextBefore: "older" } },
      });
      vi.spyOn(host, "loadEarlierTasks").mockImplementation(async () => {
        await page.promise;
        read.mockReturnValue(full);
        // Notify the sidebar that the mock's task window changed.
        host.setEnvironmentConnected(full.environments[0]!.id, true);
      });
      return "/";
    });
    await click(element('button[aria-label="Search"]'));
    const input = element<HTMLInputElement>("#sidebar-search");
    await typeInto(input, query);
    await click(element(".side-results .sidebar__more"));
    await act(async () => {
      await vi.waitFor(() => expect(search).toHaveBeenCalledOnce());
    });
    await act(async () => {
      input.focus();
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    const selected = '[aria-selected="true"] .side-task__title';
    expect(element(`[aria-labelledby="sidebar-results-earlier"] ${selected}`).textContent).toBe(
      query,
    );

    if (when === "before") {
      // The exact title is now the first local result, ahead of the newer task.
      await act(async () => page.resolve());
      const titles = document.querySelectorAll(
        '[aria-labelledby="sidebar-results-task"] .side-task__title',
      );
      expect(Array.from(titles, (title) => title.textContent)).toEqual([
        query,
        "Plan for Solstice",
      ]);
      expect.soft(element(`#sidebar-results ${selected}`).textContent).toBe(query);
    }
    await pressEnter(input);
    if (when === "after") await act(async () => page.resolve());
    expect.soft(element(".conv-header__name").textContent).toBe(query);
    expect(history.at(-1)?.path).toBe(`/tasks/${chosen}`);
  },
);
