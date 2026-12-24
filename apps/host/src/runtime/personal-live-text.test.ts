import { createId, surrogateSafeCut } from "@opensteer/core";
import { PersonalSyncSocket, type PersonalLiveUpdate } from "@opensteer/orchestration";
import {
  RunnerBootIdSchema,
  RunnerConnectionIdSchema,
  RunnerConnectionLeaseIdSchema,
  type RunnerToHostMessage,
} from "@opensteer/protocol";
import { ScopedHostMessageSchema, type ScopedHostMessage } from "@opensteer/protocol/personal-sync";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PersonalLiveText } from "./personal-live-text.js";

type RunnerLive = Extract<RunnerToHostMessage, { type: "runner.live" }>;

let fixture: Awaited<ReturnType<typeof liveFixture>>;

beforeEach(async () => {
  vi.useFakeTimers();
  fixture = await liveFixture();
});

afterEach(() => {
  fixture.live.close();
  fixture.socket.close("test complete");
  vi.useRealTimers();
});

it.each([
  ["paragraph", "First paragraph.\n\n", "Second paragraph"],
  ["list item", "- First item\n", "- Second item"],
  ["fence", "```ts\nfirst()\n\nlast()\n```\n", "After the fence"],
  ["heading", "Previous content\n", "## Next section\n"],
])("flushes at a Markdown %s boundary", async (_kind, first, rest) => {
  fixture.append(first + rest);
  await vi.advanceTimersByTimeAsync(0);
  expect(fixture.frames().map(({ update }) => update)).toEqual([
    { operation: "replace", offset: 0, totalLength: first.length, incomplete: false, text: first },
  ]);
});

it("releases an unfinished block at 400 ms during continued output", async () => {
  fixture.append("A");
  await vi.advanceTimersByTimeAsync(200);
  fixture.append(" longer");
  await vi.advanceTimersByTimeAsync(199);
  expect(fixture.frames()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(fixture.frames()[0]?.update).toMatchObject({ text: "A longer", totalLength: 8 });
});

it("releases a quiet unfinished suffix after 800 ms and appends at UTF-16 offsets", async () => {
  fixture.append("🙂\n\nA");
  await vi.advanceTimersByTimeAsync(799);
  expect(fixture.frames()).toHaveLength(1);
  expect(fixture.frames()[0]?.update).toMatchObject({ text: "🙂\n\n", totalLength: 4 });
  await vi.advanceTimersByTimeAsync(1);
  expect(fixture.frames()[1]?.update).toEqual({
    operation: "append",
    text: "A",
    offset: 4,
    totalLength: 5,
  });
});

it("sends a Runner replacement as a replacement even when its new text is longer", async () => {
  fixture.append("🙂\n\n");
  await vi.advanceTimersByTimeAsync(0);
  fixture.accept({ stream: "assistant", op: "replace", text: "Repaired!", length: 9 });
  await vi.advanceTimersByTimeAsync(0);
  expect(fixture.frames()[1]?.update).toEqual({
    operation: "replace",
    text: "Repaired!",
    offset: 0,
    totalLength: 9,
    incomplete: false,
  });
});

it("bounds encoded replacements and keeps the newest UTF-16 tail", async () => {
  const text = "\u0001".repeat(6_000) + "🙂";
  fixture.accept({ stream: "assistant", op: "replace", text, length: text.length });
  await vi.advanceTimersByTimeAsync(0);
  const frame = fixture.frames()[0]!;
  expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(16 * 1024);
  expect(frame.update).toMatchObject({
    operation: "replace",
    totalLength: text.length,
    incomplete: true,
  });
  if (frame.update.operation !== "replace") throw new Error("Expected a live replacement");
  expect(frame.update.text).toBe(text.slice(frame.update.offset));
  expect(frame.update.text.endsWith("🙂")).toBe(true);
});

it("applies paragraph timing to reasoning and retains the short tool coalescing delay", async () => {
  fixture.accept({
    stream: "reasoning",
    blockId: "reasoning",
    op: "append",
    at: 0,
    text: "Thinking.",
  });
  fixture.accept({ stream: "tool", callId: "tool", op: "append", at: 0, text: "Output" });
  await vi.advanceTimersByTimeAsync(49);
  expect(fixture.frames()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(fixture.frames()).toHaveLength(1);
  expect(fixture.frames()[0]?.update).toMatchObject({ text: "Output" });
  await vi.advanceTimersByTimeAsync(750);
  expect(fixture.frames()[1]?.item).toMatchObject({ kind: "reasoning" });
  expect(fixture.frames()[1]?.update).toMatchObject({ text: "Thinking." });
});

it("sends the durable item before its close and discards the pending suffix", async () => {
  fixture.append("Live text.\n\nUnfinished preview.");
  await vi.advanceTimersByTimeAsync(0);
  fixture.finalize("Final assistant text.");
  fixture.append(" Late.");
  await vi.advanceTimersByTimeAsync(800);
  expect(fixture.deliveries).toMatchObject([
    { type: "host.synchronized", throughSequence: "1" },
    { type: "host.live", itemId: fixture.itemId, update: { text: "Live text.\n\n" } },
    {
      type: "host.changes",
      throughSequence: "2",
      changes: [
        { entityId: fixture.itemId, value: { view: { preview: "Final assistant text." } } },
      ],
    },
    {
      type: "host.live",
      itemId: fixture.itemId,
      afterSequence: "2",
      update: { operation: "close" },
    },
  ]);
  expect(fixture.live.read(fixture.scope)).toEqual([]);
});

it("holds a provisional reply until its thread's tail is known, then draws it after every durable card", async () => {
  fixture.live.close();
  fixture.socket.close("replaced");
  fixture = await liveFixture({ tail: null });
  fixture.accept({ stream: "assistant", op: "replace", text: "Reply", length: 5 });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(fixture.frames()).toEqual([]);
  fixture.live.observeTail(fixture.threadId, "5");
  await vi.advanceTimersByTimeAsync(100);
  expect(fixture.frames()[0]).toMatchObject({
    type: "host.live",
    item: { id: fixture.itemId, position: "6" },
    update: { operation: "replace", text: "Reply" },
  });
});

it("moves a provisional reply past a tool step that committed before it", async () => {
  fixture.accept({ stream: "assistant", op: "replace", text: "Reply", length: 5 });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(fixture.frames()[0]).toMatchObject({ item: { position: "3" } });
  fixture.live.observeTail(fixture.threadId, "7");
  await vi.advanceTimersByTimeAsync(100);
  const moved = fixture.frames().at(-1);
  expect(moved).toMatchObject({ type: "host.live", item: { id: fixture.itemId, position: "8" } });
  fixture.accept({ stream: "assistant", op: "append", at: 5, text: " more" });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(fixture.frames().at(-1)).toMatchObject({ item: { position: "8" } });
});

it("sends nothing of a card after its close, however often the tail moved it", async () => {
  const f = recorded();
  f.live.observeTail(f.threadId, "0");
  f.append("a");
  f.append("a");
  for (const tail of ["1", "2", "3"]) f.live.observeTail(f.threadId, tail);
  // The move sent the whole text, so nothing is left to send by the clock.
  expect(vi.getTimerCount()).toBe(0);
  f.append("a");
  f.live.observeTail(f.threadId, "4");
  f.finish("5");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(f.published.map(({ item, update }) => [item?.position, update])).toEqual([
    ["2", expect.objectContaining({ text: "aa" })],
    ["3", expect.objectContaining({ text: "aa" })],
    ["4", expect.objectContaining({ text: "aa" })],
    ["5", expect.objectContaining({ text: "aaa" })],
    [undefined, { operation: "close" }],
  ]);
});

it("continues a moved card from the text its move sent", async () => {
  const f = recorded();
  f.live.observeTail(f.threadId, "0");
  f.append("Steps\n-");
  f.live.observeTail(f.threadId, "1");
  await vi.advanceTimersByTimeAsync(1_000);
  // Now a list item, so a Markdown boundary lies inside what the viewer already has.
  f.append(" one");
  await vi.advanceTimersByTimeAsync(1_000);
  const texts = f.published.map(({ update }) => ("text" in update ? update.text : ""));
  expect(texts).toEqual(["Steps\n-", "Steps\n- one"]);
  expect(f.live.read(f.scope)).toMatchObject([{ update: { text: "Steps\n- one" } }]);
});

describe("following a thread's tail", () => {
  /** Tail reads answered by hand, so a commit can land while one is under way. */
  function tailReads() {
    const reads: { threadId: string; answer: (position: string) => Promise<void> }[] = [];
    const readTail = (threadId: string) => {
      const { promise, resolve } = Promise.withResolvers<string>();
      reads.push({
        threadId,
        answer: async (position) => {
          resolve(position);
          await vi.advanceTimersByTimeAsync(0);
        },
      });
      return promise;
    };
    return { reads, readTail };
  }

  it("reads it only for a commit to a thread with a card on screen", async () => {
    const { reads, readTail } = tailReads();
    const f = recorded({ readTail });
    const other = f.run(undefined, createId("thread"));
    other.track();
    expect(reads.map(({ threadId }) => threadId)).toEqual([f.threadId, other.threadId]);
    await reads[0]!.answer("2");
    await reads[1]!.answer("2");
    const inFirst = new Set(["shell", `thread:${f.threadId}`]);
    const elsewhere = new Set(["shell", `thread:${other.threadId}`, "requests"]);
    // Nothing on screen: durable commits cost no read.
    for (let commit = 0; commit < 100; commit++) f.live.committed(inFirst);
    expect(reads).toHaveLength(2);
    // The next card reads its own place, after the durable cards those commits placed.
    f.append("Reply");
    expect(reads).toHaveLength(3);
    expect(f.published).toEqual([]);
    await reads[2]!.answer("5");
    expect(f.published).toMatchObject([{ item: { position: "6" }, update: { text: "Reply" } }]);
    for (let commit = 0; commit < 100; commit++) f.live.committed(elsewhere);
    expect(reads).toHaveLength(3);
    f.live.committed(inFirst);
    expect(reads).toHaveLength(4);
    await reads[3]!.answer("7");
    expect(f.published.at(-1)).toMatchObject({ item: { position: "8" } });
  });

  it("never places a card by a tail read before a later commit", async () => {
    const { reads, readTail } = tailReads();
    const f = recorded({ readTail });
    // A tool step commits while the Run's first read is under way, with no card on screen.
    f.live.committed(new Set([`thread:${f.threadId}`]));
    await reads[0]!.answer("2");
    await reads[1]!.answer("3");
    f.append("Reply.\n\n");
    expect(f.published).toMatchObject([{ item: { position: "4" } }]);
  });

  it("reads once more for the commits made during a read, however many", async () => {
    const { reads, readTail } = tailReads();
    const f = recorded({ readTail });
    // Held until the first read answers, and every append of the held card shares it.
    for (let i = 0; i < 20; i++) f.append("a");
    const changed = new Set([`thread:${f.threadId}`]);
    for (let commit = 0; commit < 20; commit++) f.live.committed(changed);
    expect(reads).toHaveLength(1);
    expect(f.published).toEqual([]);
    await reads[0]!.answer("2");
    expect(f.published).toMatchObject([{ item: { position: "3" } }]);
    expect(reads).toHaveLength(2);
    await reads[1]!.answer("4");
    expect(f.published.at(-1)).toMatchObject({ item: { position: "5" } });
    expect(reads).toHaveLength(2);
  });

  it("moves the cards of every Run in the thread", async () => {
    const f = recorded();
    const second = f.run();
    second.track();
    f.live.observeTail(f.threadId, "1");
    f.append("First");
    second.append("Second");
    f.live.observeTail(f.threadId, "4");
    expect(f.published.map(({ runId, item }) => [runId, item?.position])).toEqual([
      [f.runId, "5"],
      [second.runId, "5"],
    ]);
  });

  it("asks again after a read failed", async () => {
    const readTail = vi
      .fn<(threadId: string) => Promise<string | undefined>>()
      .mockRejectedValueOnce(new Error("connection lost"))
      .mockResolvedValue("2");
    const onError = vi.fn();
    const f = recorded({ readTail, onError });
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledOnce();
    f.append("Reply");
    await vi.advanceTimersByTimeAsync(0);
    expect(f.published).toMatchObject([{ item: { position: "3" }, update: { text: "Reply" } }]);
  });
});

it("replaces worker placement on the existing run card without creating transcript rows", async () => {
  for (const text of ["checking", "worker", "local"]) {
    fixture.accept({ stream: "placement", op: "replace", text, length: text.length });
    await vi.advanceTimersByTimeAsync(100);
    const frame = fixture.frames().at(-1);
    expect(frame).toMatchObject({
      itemId: "run:" + fixture.runId,
      update: { operation: "replace", text },
    });
    expect(frame?.item).toBeUndefined();
  }
});

it("tracks incremental frame byte budgets without per-chunk JSON.stringify and handles escapes, emoji, lone surrogates, and trimming", async () => {
  const stringifySpy = vi.spyOn(JSON, "stringify");
  // First chunk creates the stream shell; subsequent chunks under 15 KiB should not call JSON.stringify on the frame.
  fixture.append('Hello "world" \\ line1\t');
  const callsAfterFirst = stringifySpy.mock.calls.length;
  const chunks = [
    "plain ascii ",
    "emoji 🙂🚀 ",
    "CJK 日本語テスト ",
    "controls \u0000\u0001\u0008\u000c\r\u001f ",
    '"quoted\\path"',
  ];
  for (const chunk of chunks) fixture.append(chunk);
  expect(stringifySpy.mock.calls.length).toBe(callsAfterFirst);
  stringifySpy.mockRestore();

  await vi.advanceTimersByTimeAsync(1_000);
  const full = 'Hello "world" \\ line1\t' + chunks.join("");
  const combined = fixture.frames().reduce((acc, f) => {
    if (f.update.operation === "replace") return f.update.text;
    if (f.update.operation === "append") return acc + f.update.text;
    return acc;
  }, "");
  expect(combined).toBe(full);

  // Lone surrogate must still normalize identically to Buffer.from(text).toString("utf8") (U+FFFD).
  fixture.accept({ stream: "assistant", op: "replace", text: "a\uD83Db", length: 3 });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(fixture.frames().at(-1)?.update).toMatchObject({
    operation: "replace",
    text: "a\uFFFDb",
    totalLength: 3,
    offset: 0,
    incomplete: false,
  });

  // Escaped control chars exceeding 15 KiB via incremental appends must still trigger trimming.
  const controlChunk = "\u0001".repeat(500);
  fixture.accept({
    stream: "assistant",
    op: "replace",
    text: controlChunk,
    length: controlChunk.length,
  });
  for (let i = 1; i < 6; i++) {
    fixture.accept({
      stream: "assistant",
      op: "append",
      at: i * controlChunk.length,
      text: controlChunk,
    });
  }
  await vi.advanceTimersByTimeAsync(1_000);
  const trimmed = fixture.frames().at(-1)!;
  expect(Buffer.byteLength(JSON.stringify(trimmed))).toBeLessThanOrEqual(16 * 1024);
  expect(trimmed.update).toMatchObject({
    operation: "replace",
    totalLength: 3_000,
    incomplete: true,
  });
});

it("keeps the window that encoding the whole text would keep, over long mixed text", async () => {
  const f = recorded();
  f.live.observeTail(f.threadId, "0");
  const pieces = [
    "plain words that stream in ",
    "Paragraph.\n\n- item one\n- item",
    "```ts\nconst a = 1;\n",
    "日本語のテキスト",
    "é🙂🚀👩‍👩‍👧",
    '\t"quoted\\path"\n',
    "\u0000\u0001\u001f".repeat(40),
    "lone high \ud83d",
    "\ude00 lone low",
    "🙂".repeat(700),
    "x".repeat(13_000),
  ];
  // A fixed sequence (mulberry32), so a failure repeats.
  let seed = 7;
  const random = (below: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
  let text = "";
  let totalLength = 0;
  const seen = { full: 0, escaped: 0, resets: 0 };
  for (let step = 0; step < 1_500; step++) {
    // The largest piece is rare: the window mostly slides by small appends.
    const added = pieces[random(random(20) ? pieces.length - 1 : pieces.length)]!;
    const reset = random(400) === 0;
    f.accept({
      stream: "tool",
      callId: "tool",
      ...(reset ? { op: "replace", length: added.length + 5 } : { op: "append", at: totalLength }),
      text: added,
    });
    // The whole text encoded, cut to its last 12 KiB at a code point, and decoded.
    const encoded = Buffer.from(reset ? added : text + added);
    let from = Math.max(0, encoded.length - 12 * 1024);
    while ((encoded[from]! & 0xc0) === 0x80) from++;
    text = encoded.subarray(from).toString("utf8");
    totalLength = reset ? added.length + 5 : totalLength + added.length;
    const frame = f.published.at(-1)!;
    const expected = () => ({
      operation: "replace" as const,
      text,
      totalLength,
      offset: totalLength - text.length,
      incomplete: text.length < totalLength,
    });
    // Then halved until its JSON, escapes included, fits the frame.
    while (Buffer.byteLength(JSON.stringify({ ...frame, update: expected() })) > 15 * 1024) {
      text = text.slice(surrogateSafeCut(text, Math.floor(text.length / 2)));
      seen.escaped++;
    }
    if (from > 0) seen.full++;
    if (reset) seen.resets++;
    expect(frame.update).toEqual(expected());
  }
  expect(seen.full).toBeGreaterThan(500);
  expect(seen.escaped).toBeGreaterThan(2);
  expect(seen.resets).toBeGreaterThan(1);
});

it("indexes bindings by thread for observeTail, read, re-tracking, and finish across multiple runs", async () => {
  const secondRunId = createId("run");
  const secondAttemptId = createId("runAttempt");
  const otherThreadId = createId("thread");
  const otherRunId = createId("run");
  fixture.live.track(secondRunId, {
    attemptId: secondAttemptId,
    bindingGeneration: 1,
    threadId: fixture.threadId,
  });
  fixture.live.track(otherRunId, {
    attemptId: createId("runAttempt"),
    bindingGeneration: 1,
    threadId: otherThreadId,
  });
  // Unrelated thread has no streams in fixture.scope.
  expect(fixture.live.read({ kind: "thread", threadId: otherThreadId })).toEqual([]);
  fixture.append("First run.\n\n");
  await vi.advanceTimersByTimeAsync(0);
  expect(fixture.live.read(fixture.scope)).toHaveLength(1);

  // Finishing the first run must keep the thread tail while the second run is still tracked.
  fixture.live.finish(
    {
      type: "runFinished",
      runId: fixture.runId,
      threadId: fixture.threadId,
      attemptId: createId("runAttempt"),
      bindingGeneration: 1,
      outcome: "completed",
    },
    "3",
  );
  fixture.live.observeTail(fixture.threadId, "9");
  // Now finish the second run; thread tail should be cleaned up and observeTail becomes a no-op.
  fixture.live.finish(
    {
      type: "runFinished",
      runId: secondRunId,
      threadId: fixture.threadId,
      attemptId: secondAttemptId,
      bindingGeneration: 1,
      outcome: "completed",
    },
    "4",
  );
  expect(fixture.live.read(fixture.scope)).toEqual([]);
});

/** What the Host itself publishes, before a socket coalesces it. */
function recorded(
  options: {
    readTail?: ConstructorParameters<typeof PersonalLiveText>[2];
    onError?: (error: unknown) => void;
  } = {},
) {
  const published: PersonalLiveUpdate[] = [];
  const live = new PersonalLiveText(
    { publishLive: (_scope, update) => void published.push(update) },
    () => {},
    options.readTail,
    options.onError,
  );
  const mainThreadId = createId("thread");
  const run = (assistantMessageId = createId("message"), threadId = mainThreadId) => {
    const runId = createId("run");
    const attemptId = createId("runAttempt");
    let at = 0;
    const accept = (item: RunnerLive["progress"]["items"][number]) =>
      live.accept(
        {
          type: "runner.live",
          bindingGeneration: 1,
          assistantMessageId,
          progress: { runId, threadId, items: [item] },
        } as unknown as RunnerLive,
        "1",
      );
    return {
      runId,
      threadId,
      scope: { kind: "thread", threadId } as const,
      track: () => live.track(runId, { attemptId, bindingGeneration: 1, threadId }),
      accept,
      append(text: string) {
        accept({ stream: "assistant", op: "append", at, text });
        at += text.length;
      },
      finish: (afterSequence: string) =>
        live.finish(
          {
            type: "runFinished",
            runId,
            threadId,
            attemptId,
            bindingGeneration: 1,
            outcome: "completed",
          },
          afterSequence,
        ),
    };
  };
  const first = run();
  first.track();
  return { live, published, run, ...first };
}

async function liveFixture(options: { readonly tail?: string | null } = {}) {
  const runId = createId("run");
  const threadId = createId("thread");
  const attemptId = createId("runAttempt");
  const itemId = createId("message");
  const scope = { kind: "thread", threadId } as const;
  const cursor = {
    deploymentId: createId("deployment"),
    viewerId: createId("user"),
    epoch: crypto.randomUUID(),
    scopeKey: `thread:${threadId}` as const,
  };
  const fence = {
    bootId: RunnerBootIdSchema.parse(`rbt_${crypto.randomUUID()}`),
    connectionId: RunnerConnectionIdSchema.parse(`rcn_${crypto.randomUUID()}`),
    connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(`rls_${crypto.randomUUID()}`),
    connectionGeneration: 1,
    runnerId: createId("runner"),
    environmentId: createId("environment"),
    bindingGeneration: 1,
  };
  let finalText: string | undefined;
  type LiveDelivery = Extract<ScopedHostMessage, { type: "host.live" }>;
  const deliveries: ScopedHostMessage[] = [];
  const socket = new PersonalSyncSocket({
    async read(_scope, resume) {
      const throughSequence = finalText === undefined ? "1" : "2";
      return {
        throughSequence,
        cursor: { ...cursor, afterSequence: throughSequence },
        frames:
          finalText === undefined || !resume
            ? []
            : [
                {
                  type: "host.changes",
                  scope,
                  throughSequence,
                  fromSequence: resume.afterSequence,
                  changes: [
                    {
                      operation: "upsert",
                      entityKind: "item",
                      entityId: itemId,
                      ordinal: 0,
                      sequence: throughSequence,
                      value: {
                        id: itemId,
                        kind: "message",
                        messageId: itemId,
                        messageKind: "assistant",
                        runId,
                        attemptId,
                        nodeId: null,
                        revision: throughSequence,
                        position: "3",
                        createdAt: new Date().toISOString(),
                        isTurnStart: false,
                        view: { preview: finalText },
                      },
                    },
                  ],
                },
              ],
      };
    },
    async send(encoded, current) {
      if (!current()) return false;
      deliveries.push(ScopedHostMessageSchema.parse(JSON.parse(encoded)));
      return true;
    },
    close() {},
  });
  const live = new PersonalLiveText({ publishLive: socket.offerLive.bind(socket) }, () => {});
  live.track(runId, { attemptId, bindingGeneration: 1, threadId });
  // The runtime reads the tail when it tracks a Run.
  if (options.tail !== null) live.observeTail(threadId, options.tail ?? "2");
  socket.subscribe({ type: "client.subscribe", subscriptionId: "detail:0", generation: 1, scope });
  await vi.advanceTimersByTimeAsync(0);
  expect(deliveries[0]?.type).toBe("host.synchronized");
  const accept = (item: RunnerLive["progress"]["items"][number]) => {
    live.accept(
      {
        type: "runner.live",
        ...fence,
        assistantMessageId: itemId,
        progress: { runId, threadId, items: [item] },
      },
      "1",
    );
  };
  let at = 0;
  return {
    live,
    runId,
    socket,
    scope,
    threadId,
    itemId,
    deliveries,
    accept,
    /** Live frames with each handle frame read as the stream its `host.live` named. */
    frames: () => {
      const named = new Map<number, LiveDelivery>();
      return deliveries.flatMap((frame): LiveDelivery[] => {
        if (frame.type === "host.live") {
          named.set(frame.handle, frame);
          return [frame];
        }
        if (frame.type !== "host.text") return [];
        const stream = named.get(frame.h)!;
        const text = { offset: frame.o, totalLength: frame.n, text: frame.t };
        return [
          {
            ...stream,
            update:
              frame.incomplete === undefined
                ? { operation: "append", ...text }
                : { operation: "replace", ...text, incomplete: frame.incomplete },
          },
        ];
      });
    },
    append(text: string) {
      accept({ op: "append", stream: "assistant", at, text });
      at += text.length;
    },
    finalize(text: string) {
      finalText = text;
      socket.wake("2");
      live.closeItem({
        type: "liveClosed",
        itemId,
        runId,
        threadId,
        attemptId,
        bindingGeneration: 1,
        nodeId: null,
        afterSequence: "2",
      });
    },
  };
}
