import { apiVersionHeaders } from "@opensteer/deployment-authority";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { createHostTransport } from "./host-transport.js";
import {
  MediaCodec,
  MediaFrameFlags,
  MediaRecordType,
  decodeMediaRecord,
  encodeAckRecord,
  encodeFrameRecord,
  encodeKeyReqRecord,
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
      expect(req.headers.origin).toBeUndefined();
      expect(req.headers["sec-websocket-extensions"]).toBeUndefined();
      for (const [key, value] of Object.entries(apiVersionHeaders())) {
        expect(req.headers[key.toLowerCase()]).toBe(value);
      }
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

  it("keeps each module's uplink independent: one's loss or detach never ends the other", async () => {
    const sockets = new Map<string, import("ws").WebSocket>();
    const arrived: string[] = [];
    const server = createServer();
    const wss = new WebSocketServer({ server, path: "/internal/v1/media" });
    wss.on("connection", (ws, req) => {
      const ticket = req.headers.authorization ?? "";
      sockets.set(ticket, ws);
      ws.on("message", () => arrived.push(ticket));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    cleanups.push(async () => {
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const transport = {
      hostOrigin: new URL(`http://127.0.0.1:${addr.port}`),
      mode: "development" as const,
    };
    const requests = { browser: 0, integrations: 0 };
    const lost = { browser: 0, integrations: 0 };
    const make = (module: "browser" | "integrations") => {
      const uplink = new MediaUplink({
        transport,
        requestTicket: async () => {
          requests[module] += 1;
        },
      });
      uplink.onDisconnected(() => {
        lost[module] += 1;
      });
      cleanups.push(() => uplink.deactivate());
      return uplink;
    };
    const browser = make("browser");
    const integrations = make("integrations");

    // The integrations module asks for its ticket when it attaches; the browser's arrives unasked.
    browser.activate();
    integrations.activate();
    integrations.requestTicket();
    expect(requests).toEqual({ browser: 0, integrations: 1 });
    await browser.connectWithTicket("browser-ticket");
    await integrations.connectWithTicket("integrations-ticket");
    await vi.waitFor(() => {
      expect(browser.connected && integrations.connected).toBe(true);
    });
    // Connected: asking again is a no-op.
    integrations.requestTicket();
    expect(requests.integrations).toBe(1);

    // The browser module detaches: only its uplink ends.
    browser.deactivate();
    expect(lost).toEqual({ browser: 1, integrations: 0 });
    await vi.waitFor(() => {
      expect(sockets.get("Bearer browser-ticket")?.readyState).toBe(3);
    });
    expect(integrations.sendRecord(encodeKeyReqRecord(1, 0))).toBe(true);
    await vi.waitFor(() => {
      expect(arrived).toEqual(["Bearer integrations-ticket"]);
    });

    // The Home drops the integrations uplink: it reconnects with a ticket of its own.
    browser.activate();
    await browser.connectWithTicket("browser-ticket-2");
    await vi.waitFor(() => {
      expect(browser.connected).toBe(true);
    });
    sockets.get("Bearer integrations-ticket")!.close();
    await vi.waitFor(() => {
      expect(lost.integrations).toBe(1);
      expect(requests.integrations).toBe(2);
    });
    expect(browser.connected).toBe(true);
    expect(lost.browser).toBe(1);
    expect(requests.browser).toBe(0);

    // The integrations module detaches: the browser's uplink stays.
    integrations.deactivate();
    expect(lost.browser).toBe(1);
    expect(browser.sendRecord(encodeKeyReqRecord(1, 0))).toBe(true);
    await vi.waitFor(() => {
      expect(arrived.at(-1)).toBe("Bearer browser-ticket-2");
    });
    expect(browser.connected).toBe(true);
  });

  it("sheds deltas before the shared socket fills and reserves the hard limit for keys and control", async () => {
    const policy = { hostOrigin: new URL("http://localhost"), mode: "development" as const };
    const hostTransport = createHostTransport(policy);
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1,
      bufferedAmount: 0,
      send: vi.fn(),
      close: vi.fn(),
    });
    vi.spyOn(hostTransport, "webSocket").mockReturnValue(
      socket as unknown as import("ws").WebSocket,
    );
    const uplink = new MediaUplink({
      transport: policy,
      hostTransport,
      requestTicket: async () => {},
    });
    cleanups.push(() => uplink.deactivate());
    uplink.activate();
    await uplink.connectWithTicket("ticket");
    socket.emit("open");
    const frame = (
      flags: number,
      codec: typeof MediaCodec.H264_ANNEX_B | typeof MediaCodec.JPEG = MediaCodec.H264_ANNEX_B,
    ) =>
      encodeFrameRecord(
        {
          flags,
          codec,
          stream: 1,
          epoch: 1,
          sequence: 2,
          keySequence: 1,
          ptsMicros: 12,
          width: 640,
          height: 480,
        },
        new Uint8Array([1]),
      );
    const delta = frame(MediaFrameFlags.NONE);
    expect(uplink.sendRecord(delta)).toBe(true);
    socket.bufferedAmount = 2 * 1024 * 1024 + 1;
    expect(uplink.sendRecord(delta)).toBe(false);
    expect(uplink.sendRecord(frame(MediaFrameFlags.KEY))).toBe(true);
    expect(uplink.sendRecord(frame(MediaFrameFlags.NONE, MediaCodec.JPEG))).toBe(true);
    expect(uplink.sendRecord(encodeAckRecord(2, 1, 1))).toBe(true);
    expect(socket.send).toHaveBeenCalledTimes(4);
    const port = new FakePort();
    uplink.attachStreamPort(1, port);
    port.received.length = 0;
    port.emit("message", { data: delta });
    port.emit("message", { data: delta });
    expect(port.received).toHaveLength(0);
    socket.bufferedAmount = 0;
    socket.send.mock.calls[0]![2]();
    socket.send.mock.calls[1]![2]();
    expect(port.received).toEqual([encodeKeyReqRecord(1, 0)]);
    port.emit("message", { data: delta });
    expect(socket.send).toHaveBeenCalledTimes(4);
    port.emit("message", { data: frame(MediaFrameFlags.KEY) });
    port.emit("message", { data: delta });
    expect(socket.send).toHaveBeenCalledTimes(6);
    socket.bufferedAmount = 8 * 1024 * 1024;
    expect(uplink.sendRecord(delta)).toBe(false);
    expect(socket.close).not.toHaveBeenCalled();
    expect(uplink.sendRecord(encodeKeyReqRecord(2, 1))).toBe(false);
    expect(socket.close).toHaveBeenCalledWith(1013, expect.any(String));
  });

  it("recovers runtime-pipe streams after soft delta shedding with a post-drain KEYREQ and keyframe fence", async () => {
    const socket = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send: vi.fn((_data: Uint8Array, _opts: unknown, _cb?: (err?: Error) => void) => undefined),
      close: vi.fn(),
    });
    const uplink = new MediaUplink({
      hostTransport: { webSocket: () => socket as unknown as WebSocket } as never,
      requestTicket: async () => undefined,
      transport: { hostOrigin: new URL("http://127.0.0.1:1"), mode: "development" },
    });
    cleanups.push(() => uplink.deactivate());
    uplink.activate();
    await uplink.connectWithTicket("ticket");
    socket.emit("open");

    const pipeSent: Uint8Array[] = [];
    uplink.setRuntimeMediaPipe({
      send: (record) => pipeSent.push(record),
      close: () => undefined,
    });

    const pipeFrame = (flags: number, sequence: number) =>
      encodeFrameRecord(
        {
          flags,
          codec: MediaCodec.H264_ANNEX_B,
          stream: 5,
          epoch: 1,
          sequence,
          keySequence: 1,
          ptsMicros: sequence * 16_000,
          width: 1280,
          height: 800,
        },
        new Uint8Array([1, 2, 3]),
      );

    expect(uplink.sendRecord(pipeFrame(MediaFrameFlags.KEY, 1))).toBe(true);
    expect(socket.send).toHaveBeenCalledTimes(1);

    // Above 2 MiB bufferedAmount, delta frames on runtime-pipe stream 5 are dropped and fenced.
    socket.bufferedAmount = 2 * 1024 * 1024 + 1;
    expect(uplink.sendRecord(pipeFrame(MediaFrameFlags.NONE, 2))).toBe(false);
    expect(uplink.sendRecord(pipeFrame(MediaFrameFlags.NONE, 3))).toBe(false);
    expect(pipeSent).toHaveLength(0);

    // Once TCP drains, the pending ws.send callback sends a single KEYREQ back over the runtime pipe.
    socket.bufferedAmount = 0;
    socket.send.mock.calls[0]![2]!();
    expect(pipeSent).toEqual([encodeKeyReqRecord(5, 0)]);

    // Post-drop deltas remain suppressed until a recovery keyframe arrives; then deltas resume.
    expect(uplink.sendRecord(pipeFrame(MediaFrameFlags.NONE, 4))).toBe(false);
    expect(socket.send).toHaveBeenCalledTimes(1);
    expect(uplink.sendRecord(pipeFrame(MediaFrameFlags.KEY, 5))).toBe(true);
    expect(uplink.sendRecord(pipeFrame(MediaFrameFlags.NONE, 6))).toBe(true);
    expect(socket.send).toHaveBeenCalledTimes(3);
  });

  it("uses an explicitly shared HostTransport when provided", async () => {
    const server = createServer();
    const wss = new WebSocketServer({ server, path: "/internal/v1/media" });
    const seenHeaders = Promise.withResolvers<import("node:http").IncomingHttpHeaders>();
    wss.on("connection", (_ws, req) => {
      seenHeaders.resolve(req.headers);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    cleanups.push(async () => {
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const policy = {
      hostOrigin: new URL(`http://127.0.0.1:${addr.port}`),
      mode: "development" as const,
    };
    const hostTransport = createHostTransport(policy);
    const webSocketSpy = vi.spyOn(hostTransport, "webSocket");
    const uplink = new MediaUplink({
      hostTransport,
      requestTicket: async () => undefined,
      transport: policy,
    });
    cleanups.push(() => uplink.deactivate());
    uplink.activate();
    await uplink.connectWithTicket("shared-ticket");
    const headers = await seenHeaders.promise;
    expect(webSocketSpy).toHaveBeenCalledTimes(1);
    expect(headers.authorization).toBe("Bearer shared-ticket");
    for (const [key, value] of Object.entries(apiVersionHeaders())) {
      expect(headers[key.toLowerCase()]).toBe(value);
    }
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
