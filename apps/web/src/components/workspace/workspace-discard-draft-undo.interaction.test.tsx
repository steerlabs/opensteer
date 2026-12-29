// @vitest-environment happy-dom
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { clientLoginId, ThreadIdSchema } from "@opensteer/core";

import { composerDraftKey, composerDrafts } from "../composer-drafts.js";
import { restoreComposerDraft } from "../../host/message-outbox.js";
import { composerText } from "../composer-editor.test-support.js";
import {
  click,
  client,
  element,
  history,
  mount,
  until,
  write,
} from "./workspace.interaction.test-support.js";

const field = () => element<HTMLElement>("[data-composer-input]");
const place = () => history.at(-1)!;
const shown = (what: string, path: (path: string) => boolean) =>
  until(`${what} never opened`, () => {
    expect(path(place().path)).toBe(true);
    return field();
  });
const openTask = async (threadId: string) => {
  await click(element(`.side-task[data-thread-id="${threadId}"] .side-task__main`));
  await shown("The task", (path) => path === `/tasks/${threadId}`);
  await until("The task's row was never marked open", () =>
    element(`.side-task[data-thread-id="${threadId}"] .side-task__main[aria-current="page"]`),
  );
};
const mounted = async (path: Parameters<typeof mount>[0]) => {
  await mount(path);
  await until("The composer never appeared", field);
};

async function twoTasks() {
  await mounted("/");
  const [first, second] = await until("The sidebar never listed two tasks", () => {
    const rows = [...document.querySelectorAll<HTMLElement>(".side-task[data-thread-id]")].map(
      (row) => row.dataset.threadId!,
    );
    expect(rows.length).toBeGreaterThanOrEqual(2);
    return rows.slice(0, 2);
  });
  return { first: first!, second: second! };
}

async function discardFromRow(threadId: string) {
  await act(async () => {
    element(`.side-task[data-thread-id="${threadId}"] .side-task__main`).dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ContextMenu" }),
    );
  });
  const discard = [...document.querySelectorAll<HTMLButtonElement>(".picker__row")].find(
    (row) => row.textContent === "Discard draft",
  );
  if (!discard) throw new Error("The row offers no Discard draft.");
  await click(discard);
  await until("The discard never offered Undo", () => {
    const action = element(".pop-up__action");
    expect(action.textContent).toBe("Undo");
    return action;
  });
}

describe("undoing a discarded draft from the sidebar", () => {
  it("restores a discarded draft that came from taking a message back for edit", async () => {
    const { first, second } = await twoTasks();
    await openTask(second);

    const snapshot = client.getSnapshot();
    const threadId = ThreadIdSchema.parse(first);
    const scope = {
      authorityKey: "host",
      deploymentId: snapshot.deploymentId!,
      viewerId: snapshot.user!.id,
      loginId: clientLoginId("login"),
    };
    const key = composerDraftKey(
      { deploymentId: scope.deploymentId, userId: scope.viewerId },
      { kind: "thread", threadId },
    );

    await act(async () => {
      const outcome = await composerDrafts.transaction((store) =>
        restoreComposerDraft(
          store,
          scope,
          {
            localId: "send-1",
            command: {
              content: [{ text: "Taken back words", type: "text" }],
              delivery: "queue",
              idempotencyKey: "send-1",
              threadId,
              type: "thread.sendMessage",
            },
            createdAt: new Date().toISOString(),
            order: 1,
            attempted: false,
            phase: "waiting",
          },
          undefined,
        ),
      );
      expect(outcome).toBe("restored");
    });

    await until("The first task was never marked as waiting", () =>
      expect(
        element(`.side-task[data-thread-id="${first}"]`).querySelector(".side-unsent"),
      ).not.toBeNull(),
    );

    await discardFromRow(first);
    expect(
      element(`.side-task[data-thread-id="${first}"]`).querySelector(".side-unsent"),
    ).toBeNull();
    // Discarding still keeps the empty record so taken-back messages are remembered.
    expect(composerDrafts.read(key)?.recoveredSendKeys).toEqual(["send-1"]);

    await click(element(".pop-up__action"));
    await until("The taken-back draft was never restored", () => {
      expect(composerDrafts.read(key)?.text).toBe("Taken back words");
      expect(composerDrafts.read(key)?.recoveredSendKeys).toEqual(["send-1"]);
      expect(
        element(`.side-task[data-thread-id="${first}"]`).querySelector(".side-unsent"),
      ).not.toBeNull();
    });
    expect(document.querySelector(".pop-up--failed")).toBeNull();

    await openTask(first);
    expect(composerText(field())).toBe("Taken back words");
  });

  it("keeps newer words and tells the person when Undo cannot restore a discarded draft", async () => {
    const { first, second } = await twoTasks();
    const snapshot = client.getSnapshot();
    const key = composerDraftKey(
      { deploymentId: snapshot.deploymentId!, userId: snapshot.user!.id },
      { kind: "thread", threadId: first },
    );

    await openTask(first);
    await write(field(), "Old words");
    await until("The old words were never saved", () =>
      expect(composerDrafts.read(key)?.text).toBe("Old words"),
    );

    await openTask(second);
    await discardFromRow(first);

    await openTask(first);
    await write(field(), "Newer words");
    await until("The newer words were never saved", () =>
      expect(composerDrafts.read(key)?.text).toBe("Newer words"),
    );

    await click(element(".pop-up__action"));
    await until("Undo never showed a failure pop-up", () => element(".pop-up--failed"));
    expect(composerDrafts.read(key)?.text).toBe("Newer words");
    expect(composerText(field())).toBe("Newer words");
  });

  it("shows a failure pop-up when restoring a discarded draft throws", async () => {
    const { first, second } = await twoTasks();
    const snapshot = client.getSnapshot();
    const key = composerDraftKey(
      { deploymentId: snapshot.deploymentId!, userId: snapshot.user!.id },
      { kind: "thread", threadId: first },
    );

    await openTask(first);
    await write(field(), "Needs restore");
    await until("The draft was never saved", () =>
      expect(composerDrafts.read(key)?.text).toBe("Needs restore"),
    );

    await openTask(second);
    await discardFromRow(first);

    const spy = vi
      .spyOn(composerDrafts, "transaction")
      .mockRejectedValueOnce(new Error("Storage unavailable"));
    try {
      await click(element(".pop-up__action"));
      await until("Undo never showed a failure pop-up", () => element(".pop-up--failed"));
    } finally {
      spy.mockRestore();
    }
  });
});
