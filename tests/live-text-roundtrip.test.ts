import { createId } from "../packages/core/src/index.js";
import { PersonalSyncSocket } from "../packages/orchestration/src/index.js";
import {
  RunnerBootIdSchema,
  RunnerConnectionIdSchema,
  RunnerConnectionLeaseIdSchema,
  type RunnerToHostMessage,
} from "../packages/protocol/src/index.js";
import {
  ScopedHostMessageSchema,
  type ScopedHostMessage,
} from "../packages/protocol/src/personal-sync.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PersonalLiveText } from "../apps/host/src/runtime/personal-live-text.js";
import { ItemTextStore } from "../packages/client/src/host/item-text-store.js";

/**
 * One reply on its way from the engine to a screen: the Host keeps a bounded tail and decides when
 * to send, the socket sends suffixes, the app puts them together. Whatever each of them saves on
 * the way, the person reads the engine's words: never a character that was not written there, and
 * all of them as soon as the engine pauses.
 */
type Item = Extract<RunnerToHostMessage, { type: "runner.live" }>["progress"]["items"][number];
type Live = Extract<ScopedHostMessage, { type: "host.live" }>;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Repeatable, so a failure names a seed that fails again. */
function random(seed: number) {
  let state = seed >>> 0;
  return (below: number) => {
    state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0;
    return ((state ^ (state >>> 13)) >>> 0) % below;
  };
}

async function journey() {
  const runId = createId("run");
  const attemptId = createId("runAttempt");
  const threadId = createId("thread");
  const messageId = createId("message");
  const scope = { kind: "thread", threadId } as const;
  const text = new ItemTextStore();
  text.generation(1);
  const named = new Map<number, Live>();
  let head = "1";
  let received = 0;
  const frames: string[] = [];
  /** As the app does: it asks again for a stream with a hole in it, and returns credit. */
  const show = (frame: Omit<Live, "handle">) => {
    const address = { subscriptionId: "detail:0", generation: 1 } as const;
    if (text.apply(frame, "9") === "repair")
      socket.resyncLive({
        ...address,
        type: "client.live.resync",
        runId,
        streamIds: [frame.streamId],
      });
    received += JSON.stringify(frame).length;
    if (received < 32 * 1024) return;
    received = 0;
    socket.ack({ ...address, throughSequence: "1" });
  };
  const socket: PersonalSyncSocket = new PersonalSyncSocket({
    read: async () => ({
      throughSequence: head,
      cursor: {
        deploymentId: createId("deployment"),
        viewerId: createId("user"),
        epoch: crypto.randomUUID(),
        scopeKey: `thread:${threadId}`,
        afterSequence: head,
      },
      frames: [],
    }),
    readLive: (at, request) => live.read(at, request),
    async send(encoded, current) {
      if (!current()) return false;
      const frame = ScopedHostMessageSchema.parse(JSON.parse(encoded));
      if (frame.type === "host.live" || frame.type === "host.text") frames.push(frame.type);
      if (frame.type === "host.live") {
        named.set(frame.handle, frame);
        show(frame);
      } else if (frame.type === "host.text") {
        const stream = named.get(frame.h)!;
        const suffix = { offset: frame.o, totalLength: frame.n, text: frame.t };
        const { update: _update, ...identity } = stream;
        show({
          ...identity,
          update:
            frame.incomplete === undefined
              ? { operation: "append", ...suffix }
              : { operation: "replace", ...suffix, incomplete: frame.incomplete },
        });
      }
      return true;
    },
    close() {},
  });
  const live: PersonalLiveText = new PersonalLiveText(
    { publishLive: socket.offerLive.bind(socket), watchedScopes: () => socket.watchedScopes() },
    () => {},
  );
  live.track(runId, { attemptId, bindingGeneration: 1, threadId });
  live.observeTail(threadId, "2");
  socket.subscribe({ type: "client.subscribe", subscriptionId: "detail:0", generation: 1, scope });
  await vi.advanceTimersByTimeAsync(0);
  const fence = {
    bootId: RunnerBootIdSchema.parse(`rbt_${crypto.randomUUID()}`),
    connectionId: RunnerConnectionIdSchema.parse(`rcn_${crypto.randomUUID()}`),
    connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(`rls_${crypto.randomUUID()}`),
    connectionGeneration: 1,
    runnerId: createId("runner"),
    environmentId: createId("environment"),
    bindingGeneration: 1,
  };
  let written = "";
  const accept = (item: Item) =>
    live.accept(
      {
        type: "runner.live",
        ...fence,
        assistantMessageId: messageId,
        progress: { runId, threadId, items: [item] },
      },
      "1",
    );
  return {
    live,
    threadId,
    frames,
    written: () => written,
    shown: () => text.get(messageId),
    write(words: string) {
      accept({ stream: "assistant", op: "append", at: written.length, text: words });
      written += words;
    },
    rewrite(words: string) {
      written = words;
      accept({ stream: "assistant", op: "replace", text: words, length: words.length });
    },
    /** The saved reply commits, and the Run with it. */
    finish() {
      head = "2";
      socket.wake(head);
      live.finish(
        {
          type: "runFinished",
          runId,
          threadId,
          attemptId,
          bindingGeneration: 1,
          outcome: "completed",
        },
        "2",
      );
    },
    close() {
      live.close();
      socket.close("done");
    },
  };
}
type Journey = Awaited<ReturnType<typeof journey>>;

/** What is on screen is a stretch of the engine's words that ends where the Host said it ends. */
function reads(reply: Journey, note: string) {
  const shown = reply.shown();
  if (!shown) return;
  expect(shown.offset + shown.text.length, note).toBe(shown.totalLength);
  const from = reply.written().slice(shown.offset, shown.totalLength);
  expect(shown.text === from, `${note}: shown text is not what was written`).toBe(true);
}

/** Once the engine pauses, every word so far is on screen, but for what no longer fits. */
async function pause(reply: Journey, note: string) {
  await vi.advanceTimersByTimeAsync(1_000);
  reads(reply, note);
  const shown = reply.shown();
  expect(shown?.totalLength, note).toBe(reply.written().length);
  expect(shown?.incomplete, note).toBe(shown!.offset > 0);
}

it("reconstructs successive 150 ms batches without sending a frame for every chunk", async () => {
  const reply = await journey();
  try {
    for (let batch = 1; batch <= 20; batch++) {
      for (const chunk of ["word ", "🙂", "東京 "]) {
        reply.write(chunk);
        await vi.advanceTimersByTimeAsync(50);
      }
      expect(reply.shown()?.text).toBe(reply.written());
      expect(reply.frames).toHaveLength(batch);
      expect(reply.frames.at(-1)).toBe(batch === 1 ? "host.live" : "host.text");
    }
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reply.frames).toHaveLength(20);
  } finally {
    reply.close();
  }
});

const pieces = [
  "plain words ",
  "日本語のテスト",
  "🦊🚀",
  "👩‍👩‍👧",
  '"quoted" \\ back\\slash ',
  "\t\u0001\u001b[31m",
  "\n\n",
  "\n- item ",
  "\n```ts\nconst a = `b`;\n```\n",
  "é".repeat(40),
];

it.each([1, 2, 3, 4, 5, 6])(
  "reads as the engine wrote it, from a first word to far past what the Host keeps (seed %i)",
  async (seed) => {
    const reply = await journey();
    const next = random(seed);
    let tail = 2;
    try {
      for (let step = 0; step < 700; step++) {
        const count = 1 + next(4);
        for (let i = 0; i < count; i++) reply.write(pieces[next(pieces.length)]!);
        // Tools commit rows beside the reply, which moves it down.
        if (next(25) === 0) reply.live.observeTail(reply.threadId, String((tail += 1 + next(3))));
        // An app takes a replacement only when it says at least as much as what it holds.
        if (next(220) === 0)
          reply.rewrite("Started again. " + "🦊 other words ".repeat(reply.written().length / 10));
        await vi.advanceTimersByTimeAsync([0, 5, 20, 60, 450][next(5)]!);
        reads(reply, `seed ${seed}, step ${step}`);
        if (next(40) !== 0) continue;
        await pause(reply, `seed ${seed}, pause ${step}`);
      }
      reply.write("last words");
      reply.finish();
      // The saved reply takes its place; live words after it would show the answer twice.
      for (let wait = 0; wait < 20; wait++) {
        await vi.advanceTimersByTimeAsync(100);
        expect(reply.shown()).toBeUndefined();
      }
    } finally {
      reply.close();
    }
  },
);

it("keeps the newest words when one piece alone is more than the Host keeps", async () => {
  const reply = await journey();
  try {
    reply.write("Start. ");
    reply.write("🦊é".repeat(20_000) + " end");
    await pause(reply, "one large piece");
    expect(reply.shown()?.text.endsWith(" end")).toBe(true);
    expect(reply.shown()!.text.length).toBeGreaterThan(2_000);
    reply.write("!");
    await pause(reply, "after it");
    expect(reply.shown()?.text.endsWith(" end!")).toBe(true);
  } finally {
    reply.close();
  }
});
