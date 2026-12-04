import {
  MEDIA_MAX_FRAME_PAYLOAD_BYTES,
  MediaRecordType,
  decodeMediaRecord,
  encodeAckRecord,
  encodeKeyReqRecord,
  type MediaRecord,
} from "@opensteer/media";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StreamEncoderWorker } from "./encoder-worker.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("StreamEncoderWorker", () => {
  function setupEnvironment() {
    const workerEvents: unknown[] = [];
    vi.stubGlobal("self", {
      postMessage: (msg: unknown) => workerEvents.push(msg),
    });

    type FakeChunk = {
      readonly type: "key" | "delta";
      readonly timestamp: number;
      readonly byteLength: number;
      copyTo(dest: Uint8Array): void;
    };

    const encoders: FakeVideoEncoder[] = [];
    class FakeVideoEncoder {
      static async isConfigSupported() {
        return { supported: true };
      }
      state: "unconfigured" | "configured" | "closed" = "unconfigured";
      encodeQueueSize = 0;
      readonly encoded: Array<{ timestamp: number; keyFrame: boolean }> = [];
      readonly #output: (chunk: FakeChunk) => void;
      readonly #error: (err: Error) => void;
      constructor(init: { output: (chunk: FakeChunk) => void; error: (err: Error) => void }) {
        this.#output = init.output;
        this.#error = init.error;
        encoders.push(this);
      }
      configure() {
        this.state = "configured";
      }
      encode(frame: { timestamp: number }, options?: { keyFrame?: boolean }) {
        this.encodeQueueSize += 1;
        this.encoded.push({ timestamp: frame.timestamp, keyFrame: Boolean(options?.keyFrame) });
      }
      emitChunk(chunk: FakeChunk) {
        this.encodeQueueSize = Math.max(0, this.encodeQueueSize - 1);
        this.#output(chunk);
      }
      emitError(err: Error) {
        this.#error(err);
      }
      close() {
        this.state = "closed";
      }
    }

    class FakeVideoFrame {
      readonly displayWidth: number;
      readonly displayHeight: number;
      readonly codedWidth: number;
      readonly codedHeight: number;
      readonly timestamp: number;
      closed = false;
      constructor(
        source: {
          displayWidth?: number;
          displayHeight?: number;
          codedWidth?: number;
          codedHeight?: number;
        },
        init?: { timestamp?: number },
      ) {
        this.displayWidth = source.displayWidth ?? 1280;
        this.displayHeight = source.displayHeight ?? 800;
        this.codedWidth = source.codedWidth ?? this.displayWidth;
        this.codedHeight = source.codedHeight ?? this.displayHeight;
        this.timestamp = init?.timestamp ?? 0;
      }
      clone() {
        return new FakeVideoFrame(this, { timestamp: this.timestamp });
      }
      close() {
        this.closed = true;
      }
    }

    vi.stubGlobal("VideoEncoder", FakeVideoEncoder);
    vi.stubGlobal("VideoFrame", FakeVideoFrame);

    const posted: MediaRecord[] = [];
    const uplinkPort = {
      onmessage: null as ((event: { data: unknown }) => void) | null,
      onmessageerror: null as (() => void) | null,
      postMessage: (raw: Uint8Array) => {
        posted.push(decodeMediaRecord(raw));
      },
      start: () => undefined,
      close: () => undefined,
    };

    let controller!: ReadableStreamDefaultController<VideoFrame>;
    const readable = new ReadableStream<VideoFrame>({
      start(c) {
        controller = c;
      },
    });

    return {
      workerEvents,
      encoders,
      FakeVideoFrame,
      posted,
      uplinkPort,
      readable,
      enqueueFrame(width: number, height: number, timestamp: number) {
        controller.enqueue(
          new FakeVideoFrame(
            { displayWidth: width, displayHeight: height, codedWidth: width, codedHeight: height },
            { timestamp },
          ) as unknown as VideoFrame,
        );
      },
    };
  }

  it("P1-2: discards in-flight pre-updateConfig hardware chunks instead of stamping them with the new wire epoch", async () => {
    const env = setupEnvironment();
    const worker = new StreamEncoderWorker({
      type: "start",
      stream: 4,
      epoch: 1,
      maxLongSide: 2560,
      maxBitrateBps: 4_000_000,
      maxFps: 60,
      config: {
        viewportWidth: 1280,
        viewportHeight: 800,
        deviceScaleFactor: 1,
        geometryRevision: 1,
      },
      readable: env.readable,
      uplinkPort: env.uplinkPort as unknown as MessagePort,
    });

    try {
      // Frame 1 is submitted to VideoEncoder under epoch 0x00010001 and stays in-flight.
      env.enqueueFrame(1280, 800, 1_000);
      await vi.waitFor(() => expect(env.encoders[0]?.encoded.length).toBe(1));

      const epoch1 = (1 << 16) | 1;
      const epoch2 = (1 << 16) | 2;
      const cfg1 = env.posted.find((r) => r.type === MediaRecordType.CONFIG);
      expect(cfg1?.type === MediaRecordType.CONFIG && cfg1.body.epoch).toBe(epoch1);

      // Before frame 1 finishes encoding, updateConfig bumps #localEpoch -> 0x00010002.
      worker.updateConfig(1, {
        viewportWidth: 1280,
        viewportHeight: 800,
        deviceScaleFactor: 1,
        geometryRevision: 2,
      });

      // Now hardware finishes the in-flight frame 1 from epoch1 -> MUST be discarded (never stamped with epoch2!).
      env.encoders[0]!.emitChunk({
        type: "key",
        timestamp: 1_000,
        byteLength: 6,
        copyTo(dest) {
          dest.set([0, 0, 0, 1, 0x65, 0x11]);
        },
      });
      const framesAfterStale = env.posted.filter((r) => r.type === MediaRecordType.FRAME);
      expect(framesAfterStale).toHaveLength(0);

      // The post-updateConfig retained re-encode is submitted as a fresh keyframe under epoch2.
      await vi.waitFor(() => expect(env.encoders[0]?.encoded.length).toBe(2));
      expect(env.encoders[0]!.encoded[1]!.keyFrame).toBe(true);

      env.encoders[0]!.emitChunk({
        type: "key",
        timestamp: 2_000,
        byteLength: 6,
        copyTo(dest) {
          dest.set([0, 0, 0, 1, 0x65, 0x22]);
        },
      });

      const frames = env.posted.filter((r) => r.type === MediaRecordType.FRAME);
      expect(frames).toHaveLength(1);
      expect(frames[0]!.type === MediaRecordType.FRAME && frames[0]!.header.epoch).toBe(epoch2);
      expect(frames[0]!.type === MediaRecordType.FRAME && frames[0]!.header.sequence).toBe(1);
    } finally {
      await worker.stop();
    }
  });

  it("P2-5: drops oversized hardware chunks (> MEDIA_MAX_FRAME_PAYLOAD_BYTES) without throwing and forces a follow-up keyframe", async () => {
    const env = setupEnvironment();
    const worker = new StreamEncoderWorker({
      type: "start",
      stream: 5,
      epoch: 1,
      maxLongSide: 2560,
      maxBitrateBps: 4_000_000,
      maxFps: 60,
      config: {
        viewportWidth: 1280,
        viewportHeight: 800,
        deviceScaleFactor: 1,
        geometryRevision: 1,
      },
      readable: env.readable,
      uplinkPort: env.uplinkPort as unknown as MessagePort,
    });

    try {
      env.enqueueFrame(1280, 800, 1_000);
      await vi.waitFor(() => expect(env.encoders[0]?.encoded.length).toBe(1));

      // Oversized chunk exceeding 4 MiB wire cap is dropped cleanly without throwing or emitting fatal.
      expect(() =>
        env.encoders[0]!.emitChunk({
          type: "key",
          timestamp: 1_000,
          byteLength: MEDIA_MAX_FRAME_PAYLOAD_BYTES + 1,
          copyTo() {
            throw new Error("should not copy oversized chunk");
          },
        }),
      ).not.toThrow();
      expect(env.posted.filter((r) => r.type === MediaRecordType.FRAME)).toHaveLength(0);
      expect(env.workerEvents).toEqual([]);

      // Next source frame is forced as a keyframe so the H.264 reference chain stays intact.
      env.enqueueFrame(1280, 800, 20_000);
      await vi.waitFor(() => expect(env.encoders[0]?.encoded.length).toBe(2));
      expect(env.encoders[0]!.encoded[1]!.keyFrame).toBe(true);
    } finally {
      await worker.stop();
    }
  });

  it("enforces frame-rate cadence inside #tryEncodeNext so early ACKs and encoder output never bypass maxFps", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
    });
    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    };
    try {
      const env = setupEnvironment();
      const worker = new StreamEncoderWorker({
        type: "start",
        stream: 6,
        epoch: 1,
        maxLongSide: 2560,
        maxBitrateBps: 4_000_000,
        maxFps: 10, // 100 ms minimum interval (85 ms threshold)
        config: {
          viewportWidth: 1280,
          viewportHeight: 800,
          deviceScaleFactor: 1,
          geometryRevision: 1,
        },
        readable: env.readable,
        uplinkPort: env.uplinkPort as unknown as MessagePort,
      });

      try {
        // Frame 1 encodes immediately at t=0.
        env.enqueueFrame(1280, 800, 1_000);
        await flushMicrotasks();
        expect(env.encoders[0]?.encoded).toHaveLength(1);

        // Frame 2 arrives only 10 ms later -> held by cadence timer.
        await vi.advanceTimersByTimeAsync(10);
        env.enqueueFrame(1280, 800, 11_000);
        await flushMicrotasks();
        expect(env.encoders[0]!.encoded).toHaveLength(1);

        // Hardware outputs Frame 1 and Host ACKs at t=15 ms -> MUST NOT bypass cadence!
        await vi.advanceTimersByTimeAsync(5);
        env.encoders[0]!.emitChunk({
          type: "key",
          timestamp: 1_000,
          byteLength: 6,
          copyTo(dest) {
            dest.set([0, 0, 0, 1, 0x65, 0x01]);
          },
        });
        env.uplinkPort.onmessage?.({
          data: encodeAckRecord(6, (1 << 16) | 1, 1),
        });
        await flushMicrotasks();
        expect(env.encoders[0]!.encoded).toHaveLength(1);

        // Once the 100 ms cadence interval elapses, Frame 2 encodes cleanly.
        await vi.advanceTimersByTimeAsync(90);
        await flushMicrotasks();
        expect(env.encoders[0]!.encoded).toHaveLength(2);
        expect(env.encoders[0]!.encoded[1]!.keyFrame).toBe(false);

        // Frame 3 arrives 5 ms after Frame 2 -> held by cadence timer until KEYREQ arrives.
        await vi.advanceTimersByTimeAsync(5);
        env.enqueueFrame(1280, 800, 115_000);
        await flushMicrotasks();
        expect(env.encoders[0]!.encoded).toHaveLength(2);
        env.uplinkPort.onmessage?.({
          data: encodeKeyReqRecord(6, (1 << 16) | 1),
        });
        await flushMicrotasks();
        expect(env.encoders[0]!.encoded).toHaveLength(3);
        expect(env.encoders[0]!.encoded[2]!.keyFrame).toBe(true);
      } finally {
        await worker.stop();
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
