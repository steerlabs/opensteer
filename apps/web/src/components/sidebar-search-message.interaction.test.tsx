// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import {
  click,
  client,
  element,
  history,
  mount,
  pageTab,
  placeParams,
  tabSearch,
  typeInto,
  until,
} from "./workspace/workspace.interaction.test-support.js";

it.each([390, 1440])(
  "brings a message beyond the loaded history into view with a tab open at %ipx",
  async (width) => {
    let threadId = "";
    await mount(
      (host) => {
        threadId = host.mockLongThread(80);
        const start =
          width === 390
            ? host.getSnapshot().threads.find((row) => row.listed && row.id !== threadId)!.id
            : threadId;
        return `/tasks/${start}${tabSearch(pageTab(host))}`;
      },
      { width },
    );
    const query = "Question 3:";
    const hit = client
      .getSnapshot()
      .transcripts[threadId]!.find(
        (entry) => entry.kind === "message" && entry.body.includes(query),
      );
    if (hit?.kind !== "message") throw new Error("Missing earlier question");
    await act(async () => client.mockWindowTail(threadId, 12));
    expect(
      client
        .getThreadTranscript(threadId)
        .getSnapshot()
        .entries.some((entry) => entry.id === hit.id),
    ).toBe(false);
    const search = vi.fn(async () => ({
      ok: true,
      data: { matches: [{ threadId, messageId: hit.id, title: "Rehearsal", excerpt: hit.body }] },
    }));
    Object.defineProperty(client.rpc, "tasks.search", { value: search });

    if (width === 1440) await click(element('button[aria-label="Hide the conversation"]'));
    else expect(element(".thread__sheet-handle").getAttribute("aria-expanded")).toBe("false");

    // Choosing the same message again after putting the conversation away is another jump.
    for (const attempt of [1, 2]) {
      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "k",
            metaKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      await typeInto(element("#sidebar-search"), query);
      await act(async () => {
        await vi.waitFor(() => expect(search).toHaveBeenCalledTimes(attempt));
      });
      const result = element('[aria-labelledby="sidebar-results-message"] [role="option"]');
      expect(result.textContent).toContain(query);
      const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockClear();
      await click(result);
      await until("The earlier question never came into view", () => {
        const found = element<HTMLElement>(`[data-message-id="${hit.id}"].transcript__found`);
        expect(found.textContent).toContain(query);
        expect(scroll.mock.contexts).toContain(found);
      });
      expect(history.at(-1)!.path).toBe(`/tasks/${threadId}`);
      expect(placeParams(history.at(-1)!.search)).toBe(placeParams(tabSearch(pageTab())));
      expect(element("#workspace-conversation").getAttribute("aria-hidden")).toBe("false");
      if (width === 390)
        expect(element(".thread__sheet-handle").getAttribute("aria-expanded")).toBe("true");
      await click(
        element(
          width === 390 ? ".thread__sheet-handle" : 'button[aria-label="Hide the conversation"]',
        ),
      );
    }
  },
);
