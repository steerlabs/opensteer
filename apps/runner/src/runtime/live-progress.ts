import {
  appendLiveStreamTail,
  liveAppendTextMaxLength,
  liveProgressMaxItems,
  liveNodeProgressMaxLength,
  type ExecutionNodeId,
  liveStreamKeyId,
  surrogateSafeCut,
  type LiveItem,
  type LiveStreamKey,
} from "@opensteer/core";

/** Bytes one live frame may carry, well inside the Runner's frame limit. */
const liveFrameMaxBytes = 512 * 1_024;
const nothingToFlush = Promise.resolve();

interface LiveStream {
  readonly key: LiveStreamKey;
  nodeId?: ExecutionNodeId;
  /** Units received but not yet sent. */
  pending: string;
  /** Total units this stream has received, sent or not. */
  length: number;
  /**
   * Unsent text was dropped while the connection was behind, so the next frame
   * replaces the stream whole instead of continuing an offset readers lack.
   */
  resync: boolean;
  /** The newest units of the stream, the same tail a reader keeps. */
  tail: string;
}

export interface LiveProgressBufferOptions {
  /** How long the first unsent text may wait for more before it is sent. */
  readonly flushIntervalMs: number;
  /**
   * Progress handed to sends that have not finished. Past it the buffer stops
   * queueing text behind a slow connection; it keeps only each stream's tail
   * and replaces the stream whole once the connection catches up.
   */
  readonly maxInFlightBytes: number;
  /** Unsent text past which the buffer sends at once rather than waiting. */
  readonly maxPendingBytes: number;
  /** Enqueues a flush in order and resolves after it leaves the delivery queue. */
  readonly send: (batches: readonly (readonly LiveItem[])[]) => Promise<void>;
}

/**
 * One Run's streaming text between its harness and the Host.
 *
 * Deltas arrive a few characters at a time. Sending each would cost a frame,
 * and on the Host a fan-out, per token, so they are coalesced on a short clock
 * and sent as appends that name the offset they continue. The Runtime queues a
 * flush before each durable event so a completion never overtakes its text.
 */
export class LiveProgressBuffer {
  readonly #options: LiveProgressBufferOptions;
  readonly #streams = new Map<string, LiveStream>();
  #pendingBytes = 0;
  #inFlightBytes = 0;
  #closed = false;
  #read = true;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: LiveProgressBufferOptions) {
    this.#options = options;
  }

  append(
    key: Exclude<LiveStreamKey, { stream: "node" | "placement" }> & {
      readonly nodeId?: ExecutionNodeId;
    },
    text: string,
  ): void {
    if (this.#closed || text.length === 0) return;
    const id = liveStreamKeyId(key);
    const stream = this.#streams.get(id) ?? {
      key,
      ...(key.nodeId === undefined ? {} : { nodeId: key.nodeId }),
      length: 0,
      pending: "",
      // Unread text is not sent piece by piece: a reader gets the stream whole.
      resync: !this.#read,
      tail: "",
    };
    this.#streams.set(id, stream);
    if (key.stream === "tool" && key.nodeId !== undefined) stream.nodeId = key.nodeId;
    stream.length += text.length;
    stream.tail = appendLiveStreamTail(stream.tail, text);
    if (!stream.resync) {
      stream.pending += text;
      this.#pendingBytes += Buffer.byteLength(text, "utf8");
    }
    if (this.#pendingBytes >= this.#options.maxPendingBytes) {
      void this.flush();
      return;
    }
    this.#schedule();
  }

  replaceNode(nodeId: ExecutionNodeId, text: string): void {
    this.#replace(
      { stream: "node", nodeId },
      text.slice(0, surrogateSafeCut(text, liveNodeProgressMaxLength)),
    );
  }

  placement(state: "checking" | "worker" | "local" | "waiting") {
    this.#replace({ stream: "placement" }, state);
  }

  #replace(key: LiveStreamKey, bounded: string) {
    if (this.#closed) return;
    const id = liveStreamKeyId(key);
    const previous = this.#streams.get(id);
    this.#pendingBytes -= Buffer.byteLength(previous?.pending ?? "", "utf8");
    this.#streams.set(id, {
      key,
      length: bounded.length,
      tail: bounded,
      pending: "",
      resync: true,
    });
    this.#schedule();
  }

  /**
   * Forgets a stream its durable event has completed. The next text for the
   * same key, such as the Run's next answer, starts a new stream at offset 0.
   * Callers flush first, so any unsent text of the old stream has already left.
   */
  complete(key: LiveStreamKey): void {
    const stream = this.#streams.get(liveStreamKeyId(key));
    if (!stream) return;
    this.#pendingBytes -= Buffer.byteLength(stream.pending, "utf8");
    this.#streams.delete(liveStreamKeyId(key));
  }

  /**
   * Queues whatever is unsent. The delivery pump owns the network wait.
   */
  flush(): Promise<void> {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    if (!this.#read || !this.#hasUnsent()) return nothingToFlush;
    if (this.#inFlightBytes >= this.#options.maxInFlightBytes) {
      // The connection is behind. Queueing more text would only grow memory;
      // each stream with unsent text is replaced whole once it catches up.
      for (const stream of this.#streams.values()) {
        if (!stream.pending) continue;
        stream.pending = "";
        stream.resync = true;
      }
      this.#pendingBytes = 0;
      // A completed send schedules the replacement without adding waiters here.
      return nothingToFlush;
    }
    const { bytes, batches } = this.#takeBatches(this.#takePending());
    if (batches.length === 0) return nothingToFlush;
    this.#inFlightBytes += bytes;
    return this.#options
      .send(batches)
      .catch(() => undefined)
      .finally(() => {
        this.#inFlightBytes -= bytes;
        if (this.#hasUnsent()) this.#schedule();
      });
  }

  /**
   * Every open stream as one `replace` item: what a new connection's reader
   * needs to draw each stream whole, whatever the old connection delivered.
   */
  replacement(): readonly LiveItem[] {
    return [...this.#streams.values()].map((stream) => replaceItem(stream));
  }

  /**
   * States every open stream whole on the next send, as a new connection's
   * readers need: nothing the old connection carried can be assumed received.
   */
  resynchronize(): void {
    if (this.#closed) return;
    for (const stream of this.#streams.values()) {
      stream.pending = "";
      stream.resync = true;
    }
    this.#pendingBytes = 0;
    void this.flush();
  }

  /**
   * Whether somebody reads this text. Until then it is kept here and none is sent; a new reader
   * gets every open stream whole.
   */
  setRead(read: boolean): void {
    if (this.#read === read) return;
    this.#read = read;
    this.resynchronize();
  }

  /** Stops accepting text and forgets what was not sent. */
  close(): void {
    this.#closed = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#streams.clear();
    this.#pendingBytes = 0;
  }

  #schedule(): void {
    if (this.#closed || !this.#read || this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.flush();
    }, this.#options.flushIntervalMs);
    this.#timer.unref?.();
  }

  #hasUnsent(): boolean {
    if (this.#closed) return false;
    for (const stream of this.#streams.values()) {
      if (stream.resync || stream.pending) return true;
    }
    return false;
  }

  #takePending(): LiveItem[] {
    const items: LiveItem[] = [];
    for (const stream of this.#streams.values()) {
      if (stream.resync) {
        stream.resync = false;
        stream.pending = "";
        items.push(replaceItem(stream));
        continue;
      }
      if (!stream.pending) continue;
      let at = stream.length - stream.pending.length;
      let rest = stream.pending;
      stream.pending = "";
      while (rest.length > 0) {
        const cut =
          rest.length <= liveAppendTextMaxLength
            ? rest.length
            : surrogateSafeCut(rest, liveAppendTextMaxLength);
        const text = rest.slice(0, cut);
        rest = rest.slice(text.length);
        items.push(appendItem(stream, at, text));
        at += text.length;
      }
    }
    this.#pendingBytes = 0;
    return items;
  }

  #takeBatches(items: readonly LiveItem[]) {
    let total = 0;
    const batches: LiveItem[][] = [];
    let batch: LiveItem[] = [];
    let batchBytes = 0;
    for (const item of items) {
      const bytes = Buffer.byteLength(JSON.stringify(item), "utf8");
      total += bytes;
      if (
        batch.length > 0 &&
        (batch.length >= liveProgressMaxItems || batchBytes + bytes > liveFrameMaxBytes)
      ) {
        batches.push(batch);
        batch = [];
        batchBytes = 0;
      }
      batch.push(item);
      batchBytes += bytes;
    }
    if (batch.length !== 0) batches.push(batch);
    return { bytes: total, batches };
  }
}

function appendItem(stream: LiveStream, at: number, text: string): LiveItem {
  const { key } = stream;
  switch (key.stream) {
    case "assistant":
      return { at, op: "append", stream: "assistant", text };
    case "reasoning":
      return { at, blockId: key.blockId, op: "append", stream: "reasoning", text };
    case "tool":
      return {
        at,
        callId: key.callId,
        ...(stream.nodeId === undefined ? {} : { nodeId: stream.nodeId }),
        op: "append",
        stream: "tool",
        text,
      };
    case "placement":
    case "node":
      return replaceItem(stream);
  }
}

function replaceItem(stream: LiveStream): LiveItem {
  const { key } = stream;
  switch (key.stream) {
    case "assistant":
      return { length: stream.length, op: "replace", stream: "assistant", text: stream.tail };
    case "reasoning":
      return {
        blockId: key.blockId,
        length: stream.length,
        op: "replace",
        stream: "reasoning",
        text: stream.tail,
      };
    case "placement":
      return { length: stream.length, op: "replace", stream: "placement", text: stream.tail };
    case "node":
      return {
        nodeId: key.nodeId,
        length: stream.length,
        op: "replace",
        stream: "node",
        text: stream.tail,
      };
    case "tool":
      return {
        callId: key.callId,
        ...(stream.nodeId === undefined ? {} : { nodeId: stream.nodeId }),
        length: stream.length,
        op: "replace",
        stream: "tool",
        text: stream.tail,
      };
  }
}
