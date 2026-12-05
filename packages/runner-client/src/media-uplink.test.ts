import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import {
  MediaCodec,
  MediaFrameFlags,
  MediaRecordType,
  decodeMediaRecord,
  encodeAckRecord,
  encodeFrameRecord,
} from "@opensteer/media";
import {
  MediaUplink,
  keepRuntimeMediaPipe,
  type MediaMessagePort,
  type RuntimeMediaPipe,
} from "./media-uplink.js";

class FakePort extends EventEmitter implements MediaMessagePort {
  readonly received: Uint8Array[] = [];
  closed = false;
  postMessage(message: unknown): void {
    if (message instanceof Uint8Array) this.received.push(message);
  }
  start(): void {}
  close(): void {
    this.closed = true;
    this.emit("close");
  }
}

describe("MediaUplink", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
  });

  it("pipes MessagePort binary frames directly to /internal/v1/media, rejects spoofed stream IDs, and routes ACKs back", async () => {
    const receivedByHost: Uint8Array[] = [];
    let hostSocket: import("ws").WebSocket | null = null;
    const server = createServer();
    const wss = new WebSocketServer({ server, path: "/internal/v1/media" });
    wss.on("connection", (ws, req) => {
      expect(req.headers.authorization).toBe("Bearer test-ticket-1");
      hostSocket = ws;
      ws.on("message", (raw) => {
        const buf =
          raw instanceof Buffer ? new Uint8Array(raw) : new Uint8Array(raw as ArrayBuffer);
        receivedByHost.push(buf);
        const rec = decodeMediaRecord(buf);
        if (rec.type === MediaRecordType.FRAME) {
          ws.send(encodeAckRecord(rec.header.stream, rec.header.epoch, rec.header.sequence), {
            binary: true,
          });
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    cleanups.push(async () => {
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    let ticketRequests = 0;
    const uplink = new MediaUplink({
      transport: { hostOrigin: new URL(`http://127.0.0.1:${addr.port}`), mode: "development" },
      requestTicket: async () => {
        ticketRequests += 1;
      },
    });
    cleanups.push(() => uplink.deactivate());
    uplink.activate();

    const port = new FakePort();
    uplink.attachStreamPort(7, port);

    await uplink.connectWithTicket("test-ticket-1");
    await vi.waitFor(() => {
      expect(uplink.connected).toBe(true);
    });
    // Worker received KEYREQ(7, 0) on connect
    expect(port.received.some((b) => decodeMediaRecord(b).type === MediaRecordType.KEYREQ)).toBe(
      true,
    );

    // Spoofed stream handle (99) is dropped silently
    const spoofed = encodeFrameRecord(
      {
        flags: MediaFrameFlags.KEY,
        codec: MediaCodec.H264_ANNEX_B,
        stream: 99,
        epoch: 1,
        sequence: 1,
        keySequence: 1,
        ptsMicros: 100,
        width: 640,
        height: 480,
      },
      new Uint8Array([0, 0, 0, 1, 0x65]),
    );
    port.emit("message", { data: spoofed });

    // Valid stream handle (7) is delivered verbatim and ACK returns to port
    const valid = encodeFrameRecord(
      {
        flags: MediaFrameFlags.KEY,
        codec: MediaCodec.H264_ANNEX_B,
        stream: 7,
        epoch: 1,
        sequence: 1,
        keySequence: 1,
        ptsMicros: 100,
        width: 1280,
        height: 720,
      },
      new Uint8Array([0, 0, 0, 1, 0x65, 0xaa]),
    );
    port.emit("message", { data: valid });

    await vi.waitFor(() => {
      expect(port.received.length).toBeGreaterThanOrEqual(2);
    });
    expect(receivedByHost).toHaveLength(1);
    expect(decodeMediaRecord(receivedByHost[0]!).type).toBe(MediaRecordType.FRAME);
    const ack = decodeMediaRecord(port.received[port.received.length - 1]!);
    expect(ack).toEqual({ type: MediaRecordType.ACK, stream: 7, epoch: 1, sequence: 1 });

    // Dropping Host socket triggers ticket re-request
    hostSocket!.close();
    await vi.waitFor(() => {
      expect(ticketRequests).toBeGreaterThanOrEqual(1);
    });
  });
});

describe("keepRuntimeMediaPipe", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A runtime whose pipe opens, fails or closes when the test says. */
  function fakeRuntime() {
    const opens: Array<{
      readonly callbacks: { onRecord(record: Uint8Array): void; onClose?(): void };
      readonly resolve: (pipe: RuntimeMediaPipe) => void;
      readonly reject: (error: Error) => void;
    }> = [];
    const closed: RuntimeMediaPipe[] = [];
    return {
      opens,
      closed,
      bridge: {
        openMediaPipe: (callbacks: { onRecord(record: Uint8Array): void; onClose?(): void }) =>
          new Promise<RuntimeMediaPipe>((resolve, reject) => {
            opens.push({ callbacks, resolve, reject });
          }),
      },
      pipe(): RuntimeMediaPipe {
        const pipe: RuntimeMediaPipe = { send: () => undefined, close: () => closed.push(pipe) };
        return pipe;
      },
    };
  }

  it("reopens a pipe that closed or failed with bounded backoff, and stops when closed", async () => {
    vi.useFakeTimers();
    const runtime = fakeRuntime();
    const pipes: Array<RuntimeMediaPipe | null> = [];
    const records: Uint8Array[] = [];
    const keeper = keepRuntimeMediaPipe({
      bridge: runtime.bridge,
      onPipe: (pipe) => pipes.push(pipe),
      onRecord: (record) => records.push(record),
    });
    expect(runtime.opens).toHaveLength(1);
    const first = runtime.pipe();
    runtime.opens[0]!.resolve(first);
    await vi.advanceTimersByTimeAsync(0);
    expect(pipes).toEqual([first]);
    runtime.opens[0]!.callbacks.onRecord(new Uint8Array([1]));
    expect(records).toEqual([new Uint8Array([1])]);

    // Closed by the runtime: said at once, opened again after the backoff.
    runtime.opens[0]!.callbacks.onClose?.();
    expect(pipes).toEqual([first, null]);
    await vi.advanceTimersByTimeAsync(499);
    expect(runtime.opens).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(runtime.opens).toHaveLength(2);

    // Failed opens wait longer each time, up to the bound.
    const delays: number[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      runtime.opens.at(-1)!.reject(new Error("refused"));
      const before = runtime.opens.length;
      let waited = 0;
      while (runtime.opens.length === before) {
        await vi.advanceTimersByTimeAsync(100);
        waited += 100;
      }
      delays.push(waited);
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 5_000, 5_000, 5_000]);

    // A late record from a pipe that already closed reaches nobody.
    runtime.opens[0]!.callbacks.onRecord(new Uint8Array([2]));
    expect(records).toHaveLength(1);

    const second = runtime.pipe();
    runtime.opens.at(-1)!.resolve(second);
    await vi.advanceTimersByTimeAsync(0);
    expect(pipes).toEqual([first, null, second]);

    keeper.close();
    expect(pipes).toEqual([first, null, second, null]);
    expect(runtime.closed).toEqual([second]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(runtime.opens).toHaveLength(8);
  });

  it("reopens on request: the current pipe ends as if it closed, and a fresh one follows", async () => {
    vi.useFakeTimers();
    const runtime = fakeRuntime();
    const pipes: Array<RuntimeMediaPipe | null> = [];
    const keeper = keepRuntimeMediaPipe({
      bridge: runtime.bridge,
      onPipe: (pipe) => pipes.push(pipe),
      onRecord: () => undefined,
    });
    const first = runtime.pipe();
    runtime.opens[0]!.resolve(first);
    await vi.advanceTimersByTimeAsync(0);
    keeper.reopen();
    expect(pipes).toEqual([first, null]);
    expect(runtime.closed).toEqual([first]);
    await vi.advanceTimersByTimeAsync(500);
    expect(runtime.opens).toHaveLength(2);
    const second = runtime.pipe();
    runtime.opens[1]!.resolve(second);
    await vi.advanceTimersByTimeAsync(0);
    expect(pipes).toEqual([first, null, second]);

    keeper.close();
    keeper.reopen();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(runtime.opens).toHaveLength(2);
  });

  it("opens nothing while the runtime is not ready, and opens at once when it is", async () => {
    vi.useFakeTimers();
    const runtime = fakeRuntime();
    let ready = false;
    const keeper = keepRuntimeMediaPipe({
      bridge: runtime.bridge,
      onPipe: () => undefined,
      onRecord: () => undefined,
      ready: () => ready,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runtime.opens).toHaveLength(0);
    ready = true;
    await vi.advanceTimersByTimeAsync(500);
    expect(runtime.opens).toHaveLength(1);

    // A pipe that opens after the keeper closed is closed, not handed on.
    keeper.close();
    const late = runtime.pipe();
    runtime.opens[0]!.resolve(late);
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.closed).toEqual([late]);
  });
});
