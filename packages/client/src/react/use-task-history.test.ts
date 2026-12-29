// @vitest-environment happy-dom
import type { MessageView } from "@opensteer/core";
import { act, createElement, memo, useContext } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { clientLoginId } from "../connections/connection-controller.js";
import { HostTransportError } from "../connections/host-transport-error.js";
import { HostClientRequestError, type MessageEntry } from "../host/client.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import { TaskHistoryContext, useTaskHistory, forkNotice } from "./use-task-history.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/**
 * Editing cuts a task back to a message, so it must name the revision the person was looking at:
 * the Host refuses the cut when the task moved on since. The actions reach each row through a
 * context, and a row may not draw again when only they changed.
 */
let root: Root | null = null;
let client: MockHostClient | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  client?.dispose();
  client = null;
});

const message = { id: "msg_1" } as MessageEntry;

async function open(
  initial: { readonly threadId: string; readonly revision: string | undefined },
  saveBeforeRewind?: (source: MessageView) => Promise<boolean>,
) {
  const host = new MockHostClient({ latencyMs: 0 });
  client = host;
  await host.load();
  const dispatch = vi.fn(async (command: { readonly type: string; readonly threadId: string }) =>
    command.type === "thread.fork"
      ? { type: "thread.fork", threadId: `${command.threadId}-copy` }
      : { type: "thread.rewind", content: [{ type: "text", text: "Earlier words" }] },
  );
  vi.spyOn(host, "dispatch").mockImplementation(dispatch as never);
  const log: string[] = [];
  let accept: (() => void) | undefined;
  let actions: React.ContextType<typeof TaskHistoryContext> = null;
  // A row as the transcript has it: it draws again only for its own message.
  const Row = memo(function Row() {
    actions = useContext(TaskHistoryContext);
    return null;
  });
  function Task(props: typeof initial) {
    const { threadId, revision } = props;
    const value = useTaskHistory(
      host,
      threadId,
      { purpose: "task", revision },
      (id) => log.push(`${threadId} opened ${id}`),
      ({ title }) => log.push(`${threadId} failed: ${title}`),
      (go) => {
        accept = go;
      },
      saveBeforeRewind
        ? { saveBeforeRewind }
        : async ({ text }) => {
            log.push(`${threadId} restored ${text}`);
            return true;
          },
    );
    return createElement(TaskHistoryContext, { value }, createElement(Row));
  }
  const container = document.createElement("div");
  root = createRoot(container);
  const show = (props: typeof initial) => act(() => root!.render(createElement(Task, props)));
  show(initial);
  return {
    log,
    host,
    show,
    sent: () => vi.mocked(host.dispatch).mock.calls.map(([command]) => command),
    /** The actions as the row last received them. */
    row: () => actions!,
    async confirm() {
      await act(async () => accept!());
    },
  };
}

const selected = {
  ...message,
  itemId: "row",
  itemRevision: "8",
  edit: { revision: 2, editedAt: "2026-01-01T00:00:00Z" },
  body: "short preview",
  previewTruncated: true,
} as MessageEntry;
const original = {
  id: selected.id,
  threadId: "thr_a",
  kind: "input",
  edit: selected.edit,
  content: [{ type: "text", text: "  All the words after editing in the queue" }],
};
const full = {
  threadId: "thr_a",
  nodeId: null,
  truncated: false,
  item: { kind: "message", id: "row", revision: "8", messageId: selected.id, view: {} },
  body: { kind: "message", message: original },
};

it.each([
  undefined,
  { ...full, truncated: true },
  { ...full, body: null },
  { ...full, body: { kind: "text", text: selected.body } },
  { ...full, item: { ...full.item, revision: "9" } },
  { ...full, body: { ...full.body, message: { ...original, id: "different" } } },
  { ...full, body: { ...full.body, message: { ...original, edit: { revision: 1 } } } },
])("keeps the chat when the selected full input is unavailable or stale (%#)", async (source) => {
  const save = vi.fn(async () => true);
  const task = await open({ threadId: "thr_a", revision: "4" }, save);
  vi.spyOn(task.host, "readTranscriptItem").mockResolvedValue(source as never);
  task.row().edit(selected);
  await task.confirm();
  expect(save).not.toHaveBeenCalled();
  expect(task.sent()).toEqual([]);
  expect(task.log).toHaveLength(1);
});

it("does not save a stale selection when the task moved during confirmation", async () => {
  const save = vi.fn(async () => true);
  const task = await open({ threadId: "thr_a", revision: "4" }, save);
  vi.spyOn(task.host, "readTranscriptItem").mockResolvedValue(full as never);
  task.row().edit(selected);
  task.show({ threadId: "thr_a", revision: "5" });
  await task.confirm();
  expect(save).not.toHaveBeenCalled();
  expect(task.sent()).toEqual([]);
  expect(task.log).toHaveLength(1);
});

it.each(["refused", "lost", "saved", "failed", "aborted", "changed", "left"])(
  "waits for the full input to be saved before one rewind (%s)",
  async (outcome) => {
    const pending = Promise.withResolvers<boolean>();
    const save = vi.fn(() => pending.promise);
    const task = await open({ threadId: "thr_a", revision: "4" }, save);
    const read = vi.spyOn(task.host, "readTranscriptItem").mockResolvedValue(full as never);
    if (outcome === "lost")
      vi.mocked(task.host.dispatch).mockRejectedValue(new HostTransportError("unreachable"));
    if (outcome === "refused")
      vi.mocked(task.host.dispatch).mockRejectedValue(
        new HostClientRequestError({ code: "conflict", message: "Task moved on", status: 409 }),
      );
    task.row().edit(selected);
    await task.confirm();
    task.row().edit(selected);
    await task.confirm();
    const dispatched = () => vi.mocked(task.host.dispatch).mock.calls.map(([command]) => command);
    expect(read).toHaveBeenCalledExactlyOnceWith("thr_a", "row");
    expect(save).toHaveBeenCalledExactlyOnceWith(original);
    expect(dispatched()).toEqual([]);
    if (outcome === "changed") task.show({ threadId: "thr_a", revision: "5" });
    if (outcome === "left") task.show({ threadId: "thr_b", revision: "4" });
    await act(async () => {
      if (outcome === "aborted") pending.reject(new Error("Aborted"));
      else pending.resolve(outcome !== "failed");
    });
    const sent = ["saved", "refused", "lost"].includes(outcome);
    expect(dispatched()).toEqual(
      sent
        ? [
            expect.objectContaining({
              type: "thread.rewind",
              messageId: selected.id,
              threadId: "thr_a",
              expectedRevision: "4",
            }),
          ]
        : [],
    );
    expect(save).toHaveBeenCalledOnce();
    expect(task.log).toHaveLength(outcome === "saved" || outcome === "left" ? 0 : 1);
  },
);

it("edits from the revision on screen when Edit was pressed", async () => {
  const task = await open({ threadId: "thr_a", revision: "4" });
  task.show({ threadId: "thr_a", revision: "5" });
  task.row().edit(message);
  // More arrives while the person reads the question. Accepting must not cut what they never saw.
  task.show({ threadId: "thr_a", revision: "6" });
  await task.confirm();
  expect(task.sent()).toEqual([
    expect.objectContaining({
      type: "thread.rewind",
      threadId: "thr_a",
      messageId: "msg_1",
      expectedRevision: "5",
    }),
  ]);
  expect(task.log).toEqual(["thr_a restored Earlier words"]);
});

it("edits a task that finished loading after its rows were drawn", async () => {
  const task = await open({ threadId: "thr_a", revision: undefined });
  task.row().edit(message);
  expect(task.log).toEqual(["thr_a failed: This task is still loading."]);
  task.show({ threadId: "thr_a", revision: "1" });
  task.row().edit(message);
  await task.confirm();
  expect(task.sent()).toEqual([expect.objectContaining({ expectedRevision: "1" })]);
});

it("acts on the task now shown, and drops an edit accepted for the one before", async () => {
  const task = await open({ threadId: "thr_a", revision: "4" });
  task.row().edit(message);
  task.show({ threadId: "thr_b", revision: "9" });
  await task.confirm();
  expect(task.sent()).toEqual([]);
  await act(async () => task.row().fork!("msg_2"));
  task.row().edit(message);
  await task.confirm();
  expect(task.sent()).toEqual([
    expect.objectContaining({ type: "thread.fork", threadId: "thr_b" }),
    expect.objectContaining({ type: "thread.rewind", threadId: "thr_b", expectedRevision: "9" }),
  ]);
  expect(task.log).toEqual(["thr_b opened thr_b-copy", "thr_b restored Earlier words"]);
});

it("only asks a capable Home for a reply folder and leaves input forks alone", async () => {
  const task = await open({ threadId: "thr_a", revision: "4" });
  await act(async () => task.row().fork!("msg_2", true));
  const snapshot = task.host.getSnapshot();
  vi.spyOn(task.host, "getSnapshot").mockReturnValue({ ...snapshot, replyFoldersAvailable: true });
  await act(async () => task.row().fork!("msg_2", true));
  await act(async () => task.row().fork!("msg_1"));
  const [older, reply, input] = task.sent();
  expect(older).not.toHaveProperty("withFiles");
  expect(reply).toMatchObject({ withFiles: true });
  expect(input).not.toHaveProperty("withFiles");
});

it("shows the sleeping computer while it wakes and stays put if the person left", async () => {
  const task = await open({ threadId: "thr_a", revision: "4" });
  const snapshot = task.host.getSnapshot();
  vi.spyOn(task.host, "getSnapshot").mockReturnValue({ ...snapshot, replyFoldersAvailable: true });
  vi.spyOn(task.host.transcriptFiles, "sleepingComputer").mockReturnValue("Waking your computer…");
  const result = Promise.withResolvers<{ type: "thread.fork"; threadId: string }>();
  vi.mocked(task.host.dispatch).mockReturnValueOnce(result.promise as never);
  vi.useFakeTimers();
  try {
    act(() => {
      task.row().fork!("msg_2", true);
    });
    act(() => {
      vi.advanceTimersByTime(1200);
    });
    expect(task.row().opening).toContain("Waking your computer");
    task.show({ threadId: "thr_b", revision: "5" });
    expect(task.row().opening).toBeNull();
    await act(async () => {
      result.resolve({ type: "thread.fork", threadId: "thr_copy" });
    });
    expect(task.log).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["return", "click again", "late error"])(
  "keeps one fork through navigation (%s)",
  async (action) => {
    const initial = { threadId: "thr_a", revision: "4" };
    const task = await open(initial);
    vi.spyOn(task.host, "getSnapshot").mockReturnValue({
      ...task.host.getSnapshot(),
      replyFoldersAvailable: true,
    });
    vi.spyOn(task.host.transcriptFiles, "sleepingComputer").mockReturnValue(
      "Waking your computer…",
    );
    const result = Promise.withResolvers<{ type: "thread.fork"; threadId: string }>();
    vi.mocked(task.host.dispatch).mockReturnValueOnce(result.promise as never);
    vi.useFakeTimers();
    try {
      act(() => {
        task.row().fork!("msg_2", true);
      });
      task.show({ threadId: "thr_b", revision: "1" });
      if (action !== "late error") {
        if (action === "click again") {
          act(() => root!.render(null));
          // Even if support is now unknown, the first request is still running.
          vi.mocked(task.host.getSnapshot).mockReturnValue({
            ...task.host.getSnapshot(),
            replyFoldersAvailable: false,
          });
        }
        task.show(initial);
        if (action === "click again")
          act(() => {
            task.row().fork!("msg_2", true);
          });
        act(() => {
          vi.advanceTimersByTime(1200);
        });
        expect(task.row().opening).toContain("Waking your computer");
        expect(task.host.dispatch).toHaveBeenCalledTimes(1);
      }
      await act(async () => {
        if (action === "late error") result.reject(new Error("Could not open the folder"));
        else result.resolve({ type: "thread.fork", threadId: "thr_copy" });
      });
      expect(task.log).toEqual(action === "click again" ? ["thr_a opened thr_copy"] : []);
      expect(task.row().opening).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  },
);

it("explains a new copy until its first send", () => {
  const forkedFrom = { threadId: "thr_a", title: "Race results", copyMessageId: "msg_2" };
  const thread = { forkedFrom, providerSessionId: null };
  expect(forkNotice(thread)).toContain("ports");
  const chatOnly = "Chat only: the folder changed during the copy.";
  expect(forkNotice({ ...thread, forkedFrom: { ...forkedFrom, chatOnly } })).toBe(chatOnly);
  expect(forkNotice({ ...thread, runQueued: true })).toBeNull();
  expect(forkNotice({ ...thread, latestRunStatus: "completed" })).toBeNull();
});

it("lets an edit run while a fork is still waiting", async () => {
  const task = await open({ threadId: "thr_a", revision: "4" });
  const firstFork = Promise.withResolvers<{ type: "thread.fork"; threadId: string }>();
  vi.mocked(task.host.dispatch).mockReturnValueOnce(firstFork.promise as never);
  try {
    act(() => {
      task.row().fork!("msg_2", true);
    });
    task.row().edit(message);
    await task.confirm();
    expect(task.sent().filter(({ type }) => type === "thread.rewind")).toEqual([
      expect.objectContaining({
        type: "thread.rewind",
        threadId: "thr_a",
        messageId: "msg_1",
        expectedRevision: "4",
      }),
    ]);
    expect(task.log).toEqual(["thr_a restored Earlier words"]);
  } finally {
    await act(async () => {
      firstFork.resolve({ type: "thread.fork", threadId: "thr_copy" });
    });
  }
});

it("forks another message while one waits, without asking twice for the same reply", async () => {
  const task = await open({ threadId: "thr_a", revision: "4" });
  vi.spyOn(task.host, "getSnapshot").mockReturnValue({
    ...task.host.getSnapshot(),
    replyFoldersAvailable: true,
  });
  const first = Promise.withResolvers<{ type: "thread.fork"; threadId: string }>();
  const second = Promise.withResolvers<{ type: "thread.fork"; threadId: string }>();
  vi.mocked(task.host.dispatch)
    .mockReturnValueOnce(first.promise as never)
    .mockReturnValueOnce(second.promise as never);
  try {
    act(() => {
      task.row().fork!("msg_2", true);
    });
    act(() => {
      task.row().fork!("msg_2", true);
    });
    expect(task.host.dispatch).toHaveBeenCalledTimes(1);

    act(() => {
      task.row().fork!("msg_3", true);
    });
    expect(task.host.dispatch).toHaveBeenCalledTimes(2);
    expect(task.host.dispatch).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ type: "thread.fork", threadId: "thr_a", messageId: "msg_3" }),
    );
  } finally {
    await act(async () => {
      first.resolve({ type: "thread.fork", threadId: "thr_copy_1" });
      second.resolve({ type: "thread.fork", threadId: "thr_copy_2" });
    });
  }
});

function losesFirstAnswer(host: MockHostClient) {
  let key: string | undefined;
  vi.mocked(host.dispatch).mockImplementation((async (command: {
    readonly type: string;
    readonly idempotencyKey?: string;
  }) => {
    if (key === undefined) {
      key = command.idempotencyKey;
      host.connection.stop();
      throw new HostTransportError("unreachable");
    }
    if (command.idempotencyKey !== key)
      throw new HostClientRequestError({
        code: "conflict",
        message: "Task moved on",
        status: 409,
      });
    return { type: "thread.rewind", content: [{ type: "text", text: "Earlier words" }] };
  }) as never);
}

it.each(["stays", "goes to another task"])(
  "gives the words back once the Home is reached after a lost answer, when the person %s",
  async (person) => {
    const task = await open({ threadId: "thr_a", revision: "4" });
    losesFirstAnswer(task.host);
    task.row().edit(message);
    await task.confirm();
    expect(task.log).toEqual([]);
    if (person !== "stays") task.show({ threadId: "thr_b", revision: "9" });
    await act(async () => void task.host.connection.start());
    await vi.waitFor(() => expect(task.log).toEqual(["thr_a restored Earlier words"]));
    expect(task.host.dispatch).toHaveBeenCalledTimes(2);
  },
);

it("never asks again after a refusal, or for somebody who signed in meanwhile", async () => {
  const task = await open({ threadId: "thr_a", revision: "4" });
  vi.useFakeTimers();
  try {
    vi.mocked(task.host.dispatch).mockRejectedValueOnce(
      new HostClientRequestError({ code: "conflict", message: "Task moved on", status: 409 }),
    );
    task.row().edit(message);
    await task.confirm();
    await act(async () => void (await vi.advanceTimersByTimeAsync(5_000)));
    expect(task.host.dispatch).toHaveBeenCalledTimes(1);
    expect(task.log).toEqual(["thr_a failed: Couldn't edit this message."]);

    task.log.length = 0;
    losesFirstAnswer(task.host);
    task.row().edit(message);
    await task.confirm();
    await act(async () => {
      task.host.connection.setLocalScope({
        authorityKey: "mock",
        deploymentId: "dep_other",
        viewerId: "usr_other",
        loginId: clientLoginId("login_other"),
      });
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(task.host.dispatch).toHaveBeenCalledTimes(2);
    expect(task.log).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("says that it couldn't confirm an edit when the answer stays away", async () => {
  const task = await open({ threadId: "thr_a", revision: "4" });
  vi.mocked(task.host.dispatch).mockRejectedValue(new HostTransportError("unreachable"));
  vi.useFakeTimers();
  try {
    task.row().edit(message);
    await task.confirm();
    await act(async () => void (await vi.advanceTimersByTimeAsync(5_000)));
    expect(task.log).toEqual(["thr_a failed: Couldn't confirm this change."]);
    expect(task.host.dispatch).toHaveBeenCalledTimes(4);
    expect(new Set(task.sent().map((command) => JSON.stringify(command))).size).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});
