import { BoundedInboxOverflowError } from "@opensteer/shared/boundedAsyncInbox";
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { SocketFrameQueue } from "./socket-frame-queue.js";

class FakeWebSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  readonly closedWith: Array<{ readonly code?: number; readonly reason?: string }> = [];
  terminated = false;

  close(code?: number, reason?: string): void {
    this.closedWith.push({
      ...(code !== undefined ? { code } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
    this.readyState = WebSocket.CLOSING;
  }

  terminate(): void {
    this.terminated = true;
    this.readyState = WebSocket.CLOSED;
  }

  emitFrame(data: Buffer | string, isBinary = false): void {
    this.emit("message", Buffer.isBuffer(data) ? data : Buffer.from(data), isBinary);
  }
}

describe("SocketFrameQueue", () => {
  it("rejects next() immediately when the signal is already aborted, even with a frame buffered", async () => {
    const socket = new FakeWebSocket();
    const queue = new SocketFrameQueue(socket as unknown as WebSocket);
    socket.emitFrame("buffered");

    const aborted = new AbortController();
    aborted.abort();

    await expect(
      queue.next(aborted.signal, 10_000, "timed out", "already aborted"),
    ).rejects.toThrow("already aborted");

    // The buffered frame must remain intact for a non-aborted read.
    const live = new AbortController();
    const frame = await queue.next(live.signal, 10_000, "timed out");
    expect(frame.data.toString("utf8")).toBe("buffered");
    queue.dispose();
  });

  it("rejects next() after dispose() instead of hanging", async () => {
    const socket = new FakeWebSocket();
    const queue = new SocketFrameQueue(socket as unknown as WebSocket);
    queue.dispose();

    await expect(queue.next(new AbortController().signal, 60_000, "timed out")).rejects.toThrow(
      /disposed/iu,
    );
  });

  it("delivers frames arriving during drainTo after the existing backlog", () => {
    const socket = new FakeWebSocket();
    const queue = new SocketFrameQueue(socket as unknown as WebSocket);
    socket.emitFrame("first");
    socket.emitFrame("second");

    const delivered: string[] = [];
    queue.drainTo((frame) => {
      delivered.push(frame.data.toString("utf8"));
      if (delivered.length === 1) {
        socket.emitFrame("third");
      }
    });

    expect(delivered).toEqual(["first", "second", "third"]);
    queue.dispose();
  });

  it("bounds buffered frames by item count and closes the socket with 1009 on overflow", async () => {
    const socket = new FakeWebSocket();
    const queue = new SocketFrameQueue(socket as unknown as WebSocket);

    for (let i = 0; i < 65; i += 1) {
      socket.emitFrame(`f${i}`);
    }

    expect(queue.ended).toBeInstanceOf(BoundedInboxOverflowError);
    expect(socket.closedWith).toEqual([{ code: 1009, reason: expect.any(String) }]);
    await expect(
      queue.next(new AbortController().signal, 10_000, "timed out"),
    ).rejects.toBeInstanceOf(BoundedInboxOverflowError);

    const delivered: string[] = [];
    expect(() =>
      queue.drainTo((frame) => {
        delivered.push(frame.data.toString("utf8"));
      }),
    ).toThrow(BoundedInboxOverflowError);
    expect(delivered).toEqual([]);
  });

  it("bounds buffered frames by total bytes and rejects an oversized frame even with a pending reader", async () => {
    const byTotalSocket = new FakeWebSocket();
    const byTotalQueue = new SocketFrameQueue(byTotalSocket as unknown as WebSocket);
    byTotalSocket.emitFrame(Buffer.alloc(600 * 1024, 0x61));
    expect(byTotalQueue.ended).toBeNull();
    byTotalSocket.emitFrame(Buffer.alloc(600 * 1024, 0x62));
    expect(byTotalQueue.ended).toBeInstanceOf(BoundedInboxOverflowError);
    expect(byTotalSocket.closedWith).toEqual([{ code: 1009, reason: expect.any(String) }]);

    const pendingSocket = new FakeWebSocket();
    const pendingQueue = new SocketFrameQueue(pendingSocket as unknown as WebSocket);
    const pending = pendingQueue.next(new AbortController().signal, 10_000, "timed out");
    pendingSocket.emitFrame(Buffer.alloc(1 * 1024 * 1024 + 1, 0x63));
    await expect(pending).rejects.toBeInstanceOf(BoundedInboxOverflowError);
    expect(pendingSocket.closedWith).toEqual([{ code: 1009, reason: expect.any(String) }]);
  });

  it("refuses to drain on a non-open socket and stops draining when closed or disposed mid-drain", () => {
    const closingSocket = new FakeWebSocket();
    const closingQueue = new SocketFrameQueue(closingSocket as unknown as WebSocket);
    closingSocket.emitFrame("must-not-deliver");
    closingSocket.readyState = WebSocket.CLOSING;
    const deliveredClosed: string[] = [];
    expect(() =>
      closingQueue.drainTo((frame) => {
        deliveredClosed.push(frame.data.toString("utf8"));
      }),
    ).toThrow(/closed/iu);
    expect(deliveredClosed).toEqual([]);

    const socket = new FakeWebSocket();
    const queue = new SocketFrameQueue(socket as unknown as WebSocket);
    socket.emitFrame("first");
    socket.emitFrame("second");
    const delivered: string[] = [];
    queue.drainTo((frame) => {
      delivered.push(frame.data.toString("utf8"));
      socket.close(1008, "invalid");
    });
    expect(delivered).toEqual(["first"]);
    queue.dispose();
  });
});
