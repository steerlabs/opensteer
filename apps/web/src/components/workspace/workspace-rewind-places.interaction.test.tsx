// @vitest-environment happy-dom
import { IDBObjectStore } from "fake-indexeddb";
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { placeContentLabel, type ContentPart } from "@opensteer/core";
import { listedPlacePart } from "@opensteer/client/composer-shelf";

import { composerDraftKey, composerDrafts, type ComposerDraft } from "../composer-drafts.js";
import { composerText } from "../composer-editor.test-support.js";
import {
  click,
  client,
  element,
  mount,
  pageTab,
  root,
  until,
} from "./workspace.interaction.test-support.js";

const field = () => element<HTMLElement>("[data-composer-input]");

describe("Edit from here keeping attached places", () => {
  it.each(["normal", "early abort", "late abort"])("saves before rewind (%s)", async (mode) => {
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

    const { deploymentId, user } = client.getSnapshot();
    const key = composerDraftKey(
      { deploymentId: deploymentId!, userId: user!.id },
      { kind: "thread", threadId },
    );
    const atRewind: (ComposerDraft | null)[] = [];
    const get = IDBObjectStore.prototype.get;
    let interrupted = false;
    vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (
      this: IDBObjectStore,
      record,
    ) {
      const request = get.call(this, record);
      if (!interrupted && mode !== "normal" && record === `draft-handoff:${key}`) {
        interrupted = true;
        if (mode === "early abort") this.transaction.abort();
        else {
          // Register after the store's onsuccess, while the transaction is still open.
          queueMicrotask(() => request.addEventListener("success", () => this.transaction.abort()));
        }
      }
      return request;
    });
    const originalDispatch = client.dispatch.bind(client);
    vi.spyOn(client, "dispatch").mockImplementation((async (
      command: Parameters<typeof client.dispatch>[0],
    ) => {
      if (command.type === "thread.rewind") {
        atRewind.push(composerDrafts.durableDraft(key));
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

    if (mode !== "normal") {
      await until("No storage warning", () =>
        expect(document.body.textContent).toContain("The chat hasn’t been edited."),
      );
      expect(atRewind).toEqual([]);
      expect(userMessage.isConnected).toBe(true);
      if (mode === "early abort") expect(composerDrafts.durableDraft(key)).toBeNull();
      else
        expect(composerDrafts.durableDraft(key)?.text).toBe(
          "Check the checkout total on this page",
        );
      await click(editButton);
    }
    await until("No rewind was requested", () => expect(atRewind).toHaveLength(1));
    expect(atRewind[0]).toMatchObject({
      text: "Check the checkout total on this page",
      places: [placePart],
    });
    await until("The rewound text and attached page chip never appeared in the composer", () => {
      expect(composerText(field())).toBe("Check the checkout total on this page");
      const chip = element(".shelf-piece--place");
      expect(chip.textContent).toContain(placeContentLabel(placePart));
      expect(document.querySelectorAll(".shelf-piece--place")).toHaveLength(1);
    });
    act(() => root!.unmount());
    await mount(`/tasks/${threadId}`, { sameHost: true });
    await until("The saved draft was missing on reopening", () => {
      expect(composerText(field())).toBe("Check the checkout total on this page");
      expect(element(".shelf-piece--place").textContent).toContain(placeContentLabel(placePart));
    });
    expect(
      vi
        .mocked(client.dispatch)
        .mock.calls.map(([command]) => command.type)
        .filter((type) => type !== "thread.visit"),
    ).toEqual(["thread.rewind"]);
  });
});
