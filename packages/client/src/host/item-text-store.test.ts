import { createId } from "@opensteer/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ItemTextStore } from "./item-text-store.js";

/**
 * What a view of live text may rely on, however often the store tells it: the store is current the
 * moment a frame is applied, a view that reads whenever it is told ends up showing exactly what the
 * store holds, and nothing is said to a view that left. How many times it is told is not a promise.
 */
const settleMs = 200;
const runId = createId("run");
const attemptId = createId("runAttempt");
const scope = { kind: "thread" as const, threadId: createId("thread") };
const liveBootId = crypto.randomUUID();

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function reply(store: ItemTextStore, itemId: string = createId("message")) {
  let sent = "";
  const address = {
    type: "host.live" as const,
    subscriptionId: "detail:0" as const,
    generation: 1,
    scope,
    liveBootId,
    runId,
    attemptId,
    bindingGeneration: 1,
    streamId: itemId,
    itemId,
    afterSequence: "1",
  };
  return {
    itemId,
    write(text: string) {
      const offset = sent.length;
      sent += text;
      return store.apply(
        { ...address, update: { operation: "append", text, offset, totalLength: sent.length } },
        "1",
      );
    },
    replace(text: string, totalLength = text.length) {
      sent = text.padStart(totalLength);
      return store.apply(
        {
          ...address,
          update: {
            operation: "replace",
            text,
            offset: totalLength - text.length,
            totalLength,
            incomplete: totalLength > text.length,
          },
        },
        "1",
      );
    },
    close: () => store.apply({ ...address, update: { operation: "close" } }, "1"),
  };
}

/** A view: it reads the store when it mounts and whenever the store tells it to. */
function view(store: ItemTextStore, itemId: string) {
  const shown: (string | undefined)[] = [store.get(itemId)?.text];
  const leave = store.subscribe(itemId, () => shown.push(store.get(itemId)?.text));
  return { shown, latest: () => shown.at(-1), leave };
}

function store() {
  const made = new ItemTextStore();
  made.generation(1);
  return made;
}

describe("live text as its views see it", () => {
  it("is current for a reader at once, before any view is told", () => {
    const text = store();
    const answer = reply(text);
    let expected = "";
    for (const token of ["The ", "quick ", "🦊 ", "jumps"]) {
      expect(answer.write(token)).toBe("applied");
      expected += token;
      expect(text.get(answer.itemId)?.text).toBe(expected);
    }
  });

  it("leaves every view on the whole text after a burst, and tells no other view", async () => {
    const text = store();
    const answers = Array.from({ length: 8 }, () => reply(text));
    const views = answers.map((answer) => view(text, answer.itemId));
    const unrelated = view(text, "elsewhere");
    let expected = "";
    for (let token = 0; token < 200; token++) {
      expected += `w${token} `;
      for (const answer of answers) answer.write(`w${token} `);
      if (token % 50 === 49) await vi.advanceTimersByTimeAsync(7);
    }
    await vi.advanceTimersByTimeAsync(settleMs);
    for (const one of views) expect(one.latest()).toBe(expected);
    expect(unrelated.shown).toHaveLength(1);
  });

  it("never brings text back after the reply was finished in the same moment", async () => {
    const text = store();
    const closed = reply(text);
    const finished = reply(text);
    const views = [view(text, closed.itemId), view(text, finished.itemId)];
    closed.write("Almost");
    finished.write("Almost");
    await vi.advanceTimersByTimeAsync(settleMs);
    closed.write(" done");
    closed.close();
    finished.write(" done");
    text.finishItem(finished.itemId);
    // The durable reply takes over here; showing the live one beside it would double the answer.
    await vi.advanceTimersByTimeAsync(settleMs);
    for (const one of views) expect(one.latest()).toBeUndefined();
    expect(closed.write("late")).toBe("ignored");
    await vi.advanceTimersByTimeAsync(settleMs);
    for (const one of views) expect(one.latest()).toBeUndefined();
  });

  it("shows a replacement made right after more text, not the text it replaced", async () => {
    const text = store();
    const answer = reply(text);
    const one = view(text, answer.itemId);
    answer.write("A draft that the engine takes back");
    answer.replace("The answer, much longer than the draft that the engine took back");
    await vi.advanceTimersByTimeAsync(settleMs);
    expect(one.latest()).toBe("The answer, much longer than the draft that the engine took back");
  });

  it("drops what a socket reset let go of, and keeps the streams it named", async () => {
    const text = store();
    const kept = reply(text);
    const gone = reply(text);
    const views = { kept: view(text, kept.itemId), gone: view(text, gone.itemId) };
    kept.write("Still going");
    gone.write("Ended while away");
    text.keep([{ runId, streamId: kept.itemId }]);
    await vi.advanceTimersByTimeAsync(settleMs);
    expect(views.kept.latest()).toBe("Still going");
    expect(views.gone.latest()).toBeUndefined();
    text.clear();
    await vi.advanceTimersByTimeAsync(settleMs);
    expect(views.kept.latest()).toBeUndefined();
  });

  it("says nothing to a view that left, even with text still on its way to it", async () => {
    const text = store();
    const answer = reply(text);
    const left = view(text, answer.itemId);
    const stays = view(text, answer.itemId);
    answer.write("One");
    await vi.advanceTimersByTimeAsync(settleMs);
    const before = left.shown.length;
    left.leave();
    answer.write(" two");
    await vi.advanceTimersByTimeAsync(settleMs);
    expect(left.shown).toHaveLength(before);
    expect(stays.latest()).toBe("One two");
  });

  it("lets a view leave, or another arrive, while the views are being told", async () => {
    const text = store();
    const answer = reply(text);
    const seen: string[] = [];
    let late: ReturnType<typeof view> | undefined;
    const leave = text.subscribe(answer.itemId, () => {
      seen.push(text.get(answer.itemId)?.text ?? "");
      leave();
      late ??= view(text, answer.itemId);
    });
    const other = view(text, answer.itemId);
    answer.write("One");
    await vi.advanceTimersByTimeAsync(settleMs);
    answer.write(" two");
    await vi.advanceTimersByTimeAsync(settleMs);
    expect(seen).toEqual(["One"]);
    expect(other.latest()).toBe("One two");
    expect(late?.latest()).toBe("One two");
  });

  it("still reaches its views where no animation frame ever comes, as in a covered window", async () => {
    // Chromium runs no animation frames for a hidden page, and a phone in the background has none.
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    const text = store();
    const answer = reply(text);
    const one = view(text, answer.itemId);
    answer.write("Written while nobody looked");
    await vi.advanceTimersByTimeAsync(settleMs);
    // Either the view was told, or whoever shows it again reads the current text.
    const again = view(text, answer.itemId);
    expect(again.latest()).toBe("Written while nobody looked");
    answer.close();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(text.get(answer.itemId)).toBeUndefined();
    expect(one.latest()).toBeUndefined();
  });
});
