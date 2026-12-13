// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import { hostMessageOutbox, taskList } from "@opensteer/client/host";
import { pointTasks } from "@opensteer/client/composer-shelf";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { viewerPictures } from "../browser/picture-source.test-support.js";
import { pointDraft } from "./submit.js";
import {
  client,
  click,
  deferred,
  goTo,
  history,
  mount,
  pageTab,
  tabSearch,
  write,
} from "../workspace/workspace.interaction.test-support.js";

let receive: Parameters<NonNullable<OpensteerDesktopBridge["onPoint"]>>[1] | undefined;
const show = vi.fn();
const bridge = {
  setBadgeCount: async () => undefined,
  onPoint: (_home, listener) => {
    receive = listener;
    return () => {
      receive = undefined;
    };
  },
} satisfies Pick<OpensteerDesktopBridge, "onPoint" | "setBadgeCount">;

async function pick(inWorkspace = false) {
  expect(receive).toBeDefined();
  await act(async () =>
    receive!(
      {
        generation: crypto.randomUUID(),
        crop: { label: "Notes", jpeg: "/9j/2Q==" },
        inWorkspace,
      },
      show,
    ),
  );
  const textarea = document.querySelector<HTMLTextAreaElement>(".point-composer textarea");
  expect(textarea).toBeTruthy();
  return textarea!;
}

const shell = { desktopBridge: bridge as unknown as OpensteerDesktopBridge };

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

it("keeps picks local and independent until Ask and discards them on dismissal", async () => {
  await mount("/", { shell, strict: true });
  const create = vi.spyOn(client, "createThread");
  const reserve = vi.spyOn(client, "createAttachment");
  await pick();
  await pick();
  expect(document.querySelectorAll(".point-pick")).toHaveLength(2);
  await click(document.querySelector(".point-pick button[aria-label='Remove Notes']")!);
  expect(document.querySelectorAll(".point-pick")).toHaveLength(1);
  await click(document.querySelector(".point-top button")!);
  expect(document.querySelector(".point-composer")).toBeNull();
  expect(create).not.toHaveBeenCalled();
  expect(reserve).not.toHaveBeenCalled();
});

it("offers a browser pick only for a live, unprotected picture", async () => {
  const pictures = viewerPictures();
  await mount((source) => "/" + tabSearch(pageTab(source)), {
    pictures: () => pictures.source,
  });
  const action = () => document.querySelector('button[aria-label="Point and ask"]');
  const frame = () => document.querySelector(".browser-stage canvas[data-point-frame]");
  expect(frame()).toBeNull();
  expect(action()).toBeNull();
  await act(async () => pictures.draw({ width: 960, height: 600, geometryRevision: 1 }));
  expect(frame()).not.toBeNull();
  expect(action()).not.toBeNull();
  await act(async () => pictures.state({ phase: "protected", stale: true }));
  expect(frame()).toBeNull();
  expect(action()).toBeNull();
});

it("starts one ordinary task on send, then targets the same task for a follow-up", async () => {
  await mount("/", { shell });
  const create = vi.spyOn(client, "createThread");
  const reserve = vi.spyOn(client, "createAttachment");
  const first = await pick();
  await write(first, "Check this");
  expect(document.querySelector(".point-composer [role=status]")?.textContent).toBeUndefined();
  expect(document.querySelector<HTMLButtonElement>(".point-send")!.disabled).toBe(false);
  await submit(first);
  const path = history.at(-1)!.path;
  expect(path).toMatch(/^\/tasks\//);
  expect(create).toHaveBeenCalledTimes(1);
  expect(reserve).toHaveBeenCalledWith(
    expect.objectContaining({ name: "Notes selection.jpg", sizeBytes: 4 }),
  );
  expect(show).toHaveBeenCalled();
  const second = await pick(true);
  expect(document.querySelector<HTMLSelectElement>(".point-top select")!.value).toBe(
    decodeURIComponent(path.slice(7)),
  );
  await write(second, "And this one");
  await submit(second);
  expect(reserve).toHaveBeenCalledTimes(2);
  expect(create).toHaveBeenCalledTimes(1);
  expect(history.at(-1)?.path).toBe(path);
});

it("outside the workspace defaults to a new task even with a task open and clears on lock", async () => {
  await mount("/", { shell });
  const task = pointTasks(taskList(client.getSnapshot()))[0]!;
  await act(async () => {
    await goTo!("/tasks/" + encodeURIComponent(task.threadId));
  });
  await pick(false);
  expect(document.querySelector<HTMLSelectElement>(".point-top select")!.value).toBe("");
  await act(async () =>
    receive!({ generation: crypto.randomUUID(), crop: null, inWorkspace: false }, show),
  );
  expect(document.querySelector(".point-composer")).toBeNull();
});

it("reuses the upload after a failed send, renews the key on edits and cleans up on dismissal", async () => {
  await mount("/", { shell });
  const task = pointTasks(taskList(client.getSnapshot()))[0]!;
  const draft = pointDraft(client, client.connection.getSnapshot().scope!);
  const reserve = vi.spyOn(client, "createAttachment");
  const discard = vi.spyOn(client, "discardAttachment");
  const enqueue = vi
    .spyOn(hostMessageOutbox(client)!, "enqueue")
    .mockRejectedValue(new Error("offline"));
  const picks = [
    {
      id: crypto.randomUUID(),
      label: "Mail",
      image: new Blob(["example"], { type: "image/jpeg" }),
    },
  ];
  const send = (body: string) => draft.send(picks, body, { threadId: task.threadId }, vi.fn());
  await expect(send("Which one?")).rejects.toThrow("offline");
  await expect(send("Which one?")).rejects.toThrow("offline");
  await expect(send("Who sent it?")).rejects.toThrow("offline");
  const keys = enqueue.mock.calls.map(([command]) => command.idempotencyKey);
  expect(keys[0]).toBe(keys[1]);
  expect(keys[2]).not.toBe(keys[0]);
  expect(reserve).toHaveBeenCalledOnce();
  draft.dispose();
  expect(discard).toHaveBeenCalledOnce();
});

it("refuses a pick for an unavailable destination before reserving any files", async () => {
  await mount("/", { shell });
  const draft = pointDraft(client, client.connection.getSnapshot().scope!);
  const reserve = vi.spyOn(client, "createAttachment");
  const image = new Blob(["sensitive"], { type: "image/jpeg" });
  await expect(
    draft.send([{ id: "one", image, label: "Mail" }], "Check", { threadId: "gone" }, vi.fn()),
  ).rejects.toThrow("available personal task");
  expect(reserve).not.toHaveBeenCalled();
  draft.dispose();
});

it("keeps a pick that arrives while an earlier send is in flight", async () => {
  await mount("/", { shell });
  const create = vi.spyOn(client, "createThread");
  const gate = deferred<void>();
  const original = create.getMockImplementation() ?? client.createThread.bind(client);
  create.mockImplementationOnce(async (...args) => {
    await gate.promise;
    return original(...args);
  });
  const first = await pick();
  await write(first, "Check this");
  const opened = deferred<void>();
  show.mockImplementationOnce(() => opened.resolve());
  await act(async () => {
    first.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }),
    );
  });
  await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
  await pick();
  expect(document.querySelectorAll(".point-pick")).toHaveLength(2);
  await act(async () => {
    gate.resolve();
    await opened.promise;
  });
  expect(document.querySelectorAll(".point-pick")).toHaveLength(1);
  const path = history.at(-1)!.path;
  expect(document.querySelector<HTMLSelectElement>(".point-top select")!.value).toBe(
    decodeURIComponent(path.slice(7)),
  );
});
