// @vitest-environment happy-dom
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { placeContentLabel, type ContentPart } from "@opensteer/core";
import { listedPlacePart } from "@opensteer/client/composer-shelf";

import { composerText } from "../composer-editor.test-support.js";
import {
  click,
  client,
  element,
  mount,
  pageTab,
  until,
} from "./workspace.interaction.test-support.js";

const field = () => element<HTMLElement>("[data-composer-input]");

describe("Edit from here keeping attached places", () => {
  it("restores an attached browser page chip above the composer after rewinding a message", async () => {
    let threadId!: string;
    await mount((source) => {
      const read = source.getSnapshot.bind(source);
      let held: ReturnType<typeof read> | null = null;
      let published: ReturnType<typeof read> | null = null;
      vi.spyOn(source, "getSnapshot").mockImplementation(() => {
        const next = read();
        if (next !== held) {
          held = next;
          published = {
            ...next,
            threads: next.threads.map((thread) =>
              thread.revision ? thread : { ...thread, revision: "1" },
            ),
          };
        }
        return published!;
      });
      const task = source
        .getSnapshot()
        .threads.find(
          (thread) => thread.listed && thread.purpose === "task" && thread.status === "idle",
        );
      if (!task) throw new Error("No idle task in mock");
      threadId = task.id;
      return `/tasks/${threadId}`;
    });
    await until("The composer never appeared", field);

    const page = pageTab(client);
    const placePart = listedPlacePart(page);
    if (!placePart) throw new Error("Expected page place part");
    const content: readonly ContentPart[] = [
      { type: "text", text: "Check the checkout total on this page" },
      placePart,
    ];
    const targetThread = client.getSnapshot().threads.find(({ id }) => id === threadId)!;
    await act(async () => {
      await client.dispatch({
        type: "thread.sendMessage",
        threadId: targetThread.id,
        delivery: "auto",
        content: [...content],
        idempotencyKey: "rewind-place-message",
      });
    });

    const userMessage = await until("The sent message never appeared", () => {
      const bubble = [...document.querySelectorAll<HTMLElement>(".msg--user-row")].find((node) =>
        node.textContent?.includes("Check the checkout total on this page"),
      );
      expect(bubble).toBeDefined();
      return bubble!;
    });

    const originalDispatch = client.dispatch.bind(client);
    vi.spyOn(client, "dispatch").mockImplementation((async (
      command: Parameters<typeof client.dispatch>[0],
    ) => {
      if (command.type === "thread.rewind") {
        return { type: "thread.rewind", content: [...content] };
      }
      return originalDispatch(command);
    }) as typeof client.dispatch);
    vi.stubGlobal("confirm", () => true);

    const editButton = element<HTMLButtonElement>(
      'button[aria-label="Edit from here"]',
      userMessage,
    );
    await click(editButton);

    await until("The rewound text and attached page chip never appeared in the composer", () => {
      expect(composerText(field())).toBe("Check the checkout total on this page");
      const chip = element(".shelf-piece--place");
      expect(chip.textContent).toContain(placeContentLabel(placePart));
    });
  });
});
