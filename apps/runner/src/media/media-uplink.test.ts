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
import { MediaUplink, type MediaMessagePort } from "./media-uplink.js";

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
