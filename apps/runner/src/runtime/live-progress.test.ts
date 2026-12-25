import { describe, expect, it, vi } from "vitest";
import { createId, type LiveItem } from "@opensteer/core";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import { LiveProgressBuffer } from "./live-progress.js";

/*
 * Ways a Run's live buffer can fail its reader or its Runner:
 * - a blocked connection lets queued progress grow without bound;
 * - text dropped under backpressure leaves the reader drawing a stream with a
 *   hole in it, with nothing to tell it so or to repair it.
 */
describe("Run live progress under backpressure", () => {
  it("replaces a node's progress whole, keeps tool attribution and forgets completed streams", async () => {
    const nodeId = createId("executionNode");
    const sent: LiveItem[][] = [];
    const buffer = new LiveProgressBuffer({
      flushIntervalMs: 10_000,
      maxInFlightBytes: 1_024 * 1_024,
      maxPendingBytes: 64 * 1_024,
      send: async (batches) => {
        sent.push(...batches.map((items) => [...items]));
      },
    });
    try {
      buffer.replaceNode(nodeId, "Reading the source");
      buffer.replaceNode(nodeId, "Checking the result");
      buffer.append({ callId: "child-tool", nodeId, stream: "tool" }, "Source");
      await buffer.flush();
      expect(sent[0]).toEqual([
        { nodeId, stream: "node", op: "replace", length: 19, text: "Checking the result" },
        { callId: "child-tool", nodeId, stream: "tool", op: "append", at: 0, text: "Source" },
      ]);
      buffer.replaceNode(nodeId, "Done");
      await buffer.flush();
      expect(sent[1]).toEqual([{ nodeId, stream: "node", op: "replace", length: 4, text: "Done" }]);
      expect(buffer.replacement()).toContainEqual({
        callId: "child-tool",
        nodeId,
        stream: "tool",
        op: "replace",
        length: 6,
        text: "Source",
      });
      buffer.complete({ nodeId, stream: "node" });
      expect(buffer.replacement().map((item) => item.stream)).toEqual(["tool"]);
    } finally {
      buffer.close();
    }
  });

  it("sends nothing while nobody reads, and each open stream whole to the next reader", async () => {
    vi.useFakeTimers();
    const sent: LiveItem[] = [];
    const buffer = new LiveProgressBuffer({
      flushIntervalMs: 10,
      maxInFlightBytes: 1_024 * 1_024,
      maxPendingBytes: 64,
      send: async (batches) => void sent.push(...batches.flat()),
    });
    try {
      buffer.append({ stream: "assistant" }, "Read. ");
      await vi.advanceTimersByTimeAsync(10);
      expect(sent.splice(0)).toEqual([
        { op: "append", stream: "assistant", at: 0, text: "Read. " },
      ]);

      buffer.setRead(false);
      for (let word = 0; word < 100; word++) {
        buffer.append({ stream: "assistant" }, "word ");
        buffer.append({ blockId: "ended", stream: "reasoning" }, "Hm. ");
        await vi.advanceTimersByTimeAsync(10);
      }
      await buffer.flush();
      buffer.complete({ blockId: "ended", stream: "reasoning" });
      expect(sent).toEqual([]);

      buffer.setRead(true);
      const text = `Read. ${"word ".repeat(100)}`;
      expect(sent.splice(0)).toEqual([
        { op: "replace", stream: "assistant", text, length: text.length },
      ]);
      buffer.append({ stream: "assistant" }, "On.");
      await vi.advanceTimersByTimeAsync(10);
      expect(sent).toEqual([{ op: "append", stream: "assistant", at: text.length, text: "On." }]);
    } finally {
      buffer.close();
      vi.useRealTimers();
    }
  });

  it("bounds what waits behind a blocked send and repairs the stream when sending resumes", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sent: LiveItem[][] = [];
    let first = true;
    const delivery = new MutationQueue();
    const buffer = new LiveProgressBuffer({
      flushIntervalMs: 1,
      maxInFlightBytes: 64 * 1_024,
      maxPendingBytes: 4 * 1_024,
      send: (batches) =>
        delivery.run(async () => {
          sent.push(...batches.map((items) => [...items]));
          if (first) {
            first = false;
            await blocked;
          }
        }),
    });

    const chunk = "x".repeat(1_024);
    let total = "";
    for (let index = 0; index < 8_192; index += 1) {
      buffer.append({ stream: "assistant" }, chunk);
      total += chunk;
      if (index % 64 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
    }
    release();
    await vi.waitFor(() =>
      expect(sent.flat().at(-1)).toMatchObject({ length: total.length, op: "replace" }),
    );
    // Eight MiB arrived while the first send was stuck. Whatever was queued
    // behind it is what is sent once it resumes, so that must stay bounded:
    // the rest of the stream travels as one replacement of its tail.
    const appendedBytes = sent
      .flat()
      .filter((item) => item.op === "append")
      .reduce((bytes, item) => bytes + item.text.length, 0);
    expect(appendedBytes).toBeLessThanOrEqual(256 * 1_024);
    const last = sent.flat().at(-1);
    expect(last).toMatchObject({ length: total.length, op: "replace", stream: "assistant" });
    expect(last?.text).toBe(total.slice(total.length - last!.text.length));
  });

  it("flushes without waiting on a blocked send when there is nothing it can send", async () => {
    const blocked = Promise.withResolvers<void>();
    let sends = 0;
    const buffer = new LiveProgressBuffer({
      flushIntervalMs: 10_000,
      maxInFlightBytes: 1,
      maxPendingBytes: 1_024,
      send: () => (++sends === 1 ? blocked.promise : Promise.resolve()),
    });
    try {
      const idle = buffer.flush();
      buffer.append({ stream: "assistant" }, "first");
      const sending = buffer.flush();
      buffer.append({ stream: "assistant" }, " second");
      for (let index = 0; index < 1_000; index += 1) expect(buffer.flush()).toBe(idle);
      await idle;
      expect(sends).toBe(1);

      blocked.reject(new Error("Disconnected"));
      await sending;
      await buffer.flush();
      expect(sends).toBe(2);
    } finally {
      blocked.resolve();
      buffer.close();
    }
  });
});
