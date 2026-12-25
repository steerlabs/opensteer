// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostClient, MessageEntry, RunEntry, TranscriptEntry } from "../host/client.js";
import type { ThreadViewState } from "../host/scoped-thread-reader.js";
import { useThreadHistory, type ThreadHistory } from "./index.js";

/*
 * What can go wrong: a chat says it is loading for ever, after a page that brought nothing or when
 * the transcript is cut again to the very same rows; it asks for the same page without end; a page
 * asked for the chat lands on the whole; a search result in the chat's own work shows nothing, or
 * takes the reader out of the chat again after they went back.
 */

const at = "2026-12-24T10:00:00.000Z";
const run = (runId: string, personWaiting: boolean, reply: string): RunEntry => ({
  createdAt: at,
  error: null,
  id: `run:${runId}`,
  kind: "run",
  personWaiting,
  replyMessageId: reply,
  runId,
  status: "completed",
});
const message = (id: string, runId: string, author: "human" | "agent" | "trigger"): MessageEntry =>
  ({
    author: { kind: author, displayName: author, userId: "tim" },
    body: id,
    createdAt: at,
    id,
    kind: "message",
    messageKind: author === "agent" ? "assistant" : "input",
    published: true,
    runId,
  }) as unknown as MessageEntry;
/** Something they asked, and its answer: two rows. */
const asked = (id: string): TranscriptEntry[] => [
  message(`${id}:ask`, id, "human"),
  run(id, true, `${id}:answer`),
  message(`${id}:answer`, id, "agent"),
];
/** A Run nobody wrote in: no row. */
const own = (id: string): TranscriptEntry[] => [
  message(`${id}:wake`, id, "trigger"),
  run(id, false, `${id}:report`),
  message(`${id}:report`, id, "agent"),
];
const talk = Array.from({ length: 6 }, (_, index) => asked(`talk-${index}`)).flat();

const thread = { id: "thr", chat: true, purpose: "task" } as never;
type Target = Parameters<typeof useThreadHistory>[3]["target"];

const roots: Root[] = [];
function screen(first: Partial<ThreadViewState>) {
  let view: ThreadViewState = {
    cuts: 1,
    entries: own("quiet"),
    generation: 1,
    hasMore: true,
    inputQueue: null,
    moreRequests: false,
    requests: [],
    runQueue: [],
    synchronized: true,
    ...first,
  };
  let target: Target = null;
  let shown!: ThreadHistory;
  const onFound = vi.fn();
  const answers: { land(landed: boolean): void; fail(): void }[] = [];
  const client = {
    loadEarlierTranscript: vi.fn(
      (_id: string, _options?: object) =>
        new Promise<boolean>((resolve, reject) =>
          answers.push({ land: resolve, fail: () => reject(new Error("Lost.")) }),
        ),
    ),
    showWholeTranscript: vi.fn(),
    getThreadTranscript: () => ({ getSnapshot: () => view, subscribe: () => () => undefined }),
  };
  const root = createRoot(document.createElement("div"));
  roots.push(root);
  function Screen() {
    shown = useThreadHistory(client as unknown as HostClient, thread, view, { target, onFound });
    return null;
  }
  const draw = () => root.render(createElement(Screen));
  act(draw);
  return {
    client,
    onFound,
    get shown() {
      return shown;
    },
    asks: () => client.loadEarlierTranscript.mock.calls.length,
    show: (next: Partial<ThreadViewState>) =>
      act(() => {
        view = { ...view, ...next };
        draw();
      }),
    find: (id: string) =>
      act(() => {
        target = { id };
        draw();
      }),
    answer: (how: "land" | "fail", landed = true, next?: Partial<ThreadViewState>) =>
      act(async () => {
        if (next) view = { ...view, ...next };
        draw();
        if (how === "land") answers.shift()!.land(landed);
        else answers.shift()!.fail();
      }),
    whole: (next: boolean) => act(() => shown.showWhole(next)),
  };
}

beforeEach(() => void vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("reads a chat back until it has something to open on, then says no more of it", async () => {
  const chat = screen({});
  expect(chat.client.loadEarlierTranscript).toHaveBeenCalledExactlyOnceWith("thr", { chat: true });
  expect(chat.shown).toMatchObject({ chat: true, earlier: "loading", opening: true, silent: true });
  await chat.answer("land", true, { entries: [...own("older"), ...own("quiet")] });
  expect(chat.asks()).toBe(2);
  await chat.answer("land", true, { entries: [...talk, ...own("older"), ...own("quiet")] });
  expect(chat.asks()).toBe(2);
  expect(chat.shown).toMatchObject({ earlier: "idle", opening: false, silent: false });
});

it.each([
  ["brings nothing", "land", "idle"],
  ["fails", "fail", "failed"],
] as const)("stops when a page %s, and starts over with each new cut", async (_, how, earlier) => {
  const chat = screen({});
  await chat.answer(how, false);
  // The very same rows: only the cut is new, by a repair and then by a new subscription.
  for (const cut of [{}, { cuts: 2 }, { generation: 2 }]) {
    if (Object.keys(cut).length) {
      chat.show(cut);
      expect(chat.shown.opening).toBe(true);
      await chat.answer(how, false);
    }
    expect(chat.shown).toMatchObject({ earlier, opening: false, silent: true });
    chat.show({ entries: own("quiet") });
    expect(chat.shown.opening).toBe(false);
  }
  expect(chat.asks()).toBe(3);
});

it("asks again for a page the cut it was read against took with it", async () => {
  const chat = screen({});
  chat.show({ cuts: 2 });
  expect(chat.asks()).toBe(1);
  await chat.answer("land", false);
  expect(chat.asks()).toBe(2);
  expect(chat.shown.opening).toBe(true);
});

it("waits to be in step before it asks, and says it is on its way", () => {
  const chat = screen({ synchronized: false });
  expect(chat.asks()).toBe(0);
  expect(chat.shown.opening).toBe(true);
  chat.show({ synchronized: true });
  expect(chat.asks()).toBe(1);
});

it("has nothing on its way at the start of its history, nor in any other task", () => {
  expect(screen({ hasMore: false }).shown).toMatchObject({ opening: false, silent: true });
  const chat = screen({});
  chat.whole(true);
  expect(chat.shown).toMatchObject({ whole: true, chat: false, conversational: false });
  expect(chat.shown).toMatchObject({ earlier: "idle", opening: false, silent: false });
});

it("keeps a page asked for the chat from saying anything of the whole", async () => {
  const chat = screen({});
  chat.whole(true);
  expect(chat.client.showWholeTranscript).toHaveBeenCalledOnce();
  act(() => chat.shown.loadEarlier());
  expect(chat.client.loadEarlierTranscript).toHaveBeenLastCalledWith("thr");
  await chat.answer("fail");
  expect(chat.shown.earlier).toBe("loading");
  await chat.answer("land");
  expect(chat.shown.earlier).toBe("idle");
});

it("opens the whole for what only the whole holds, once for each time it is asked", async () => {
  const chat = screen({ entries: [...own("quiet"), ...talk], hasMore: false });
  chat.find("talk-0:answer");
  expect(chat.shown.whole).toBe(false);
  // Named before it is loaded.
  chat.find("older:report");
  expect(chat.shown.whole).toBe(false);
  chat.show({ entries: [...own("older"), ...own("quiet"), ...talk] });
  expect(chat.shown.whole).toBe(true);
  chat.whole(false);
  expect(chat.shown.whole).toBe(false);
  chat.show({ entries: [...own("older"), ...own("quiet"), ...talk, ...asked("next")] });
  expect(chat.shown.whole).toBe(false);
  chat.find("older:wake");
  expect(chat.shown.whole).toBe(true);
});

it("says what was sought is there once the whole is, and only while it is what is sought", async () => {
  const chat = screen({ entries: [...own("older"), ...own("quiet"), ...talk], hasMore: false });
  chat.find("older:report");
  expect(chat.client.loadEarlierTranscript).toHaveBeenLastCalledWith("thr", {
    throughItemId: "older:report",
  });
  expect(chat.onFound).not.toHaveBeenCalled();
  await chat.answer("land");
  expect(chat.onFound).toHaveBeenCalledOnce();
  chat.whole(false);
  chat.find("quiet:report");
  // What the chat shows itself needs no other place to be found in.
  chat.find("talk-0:answer");
  await chat.answer("land");
  expect(chat.onFound).toHaveBeenCalledOnce();
});
