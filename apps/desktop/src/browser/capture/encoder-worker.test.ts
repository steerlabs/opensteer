import {
  MEDIA_MAX_FRAME_PAYLOAD_BYTES,
  MediaCodec,
  MediaFrameFlags,
  MediaRecordType,
  decodeMediaRecord,
  encodeAckRecord,
  encodeKeyReqRecord,
  encodeRateRecord,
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
      readonly configurations: VideoEncoderConfig[] = [];
      readonly #output: (chunk: FakeChunk) => void;
      readonly #error: (err: Error) => void;
      constructor(init: { output: (chunk: FakeChunk) => void; error: (err: Error) => void }) {
        this.#output = init.output;
        this.#error = init.error;
        encoders.push(this);
      }
      configure(config: VideoEncoderConfig) {
        this.configurations.push(config);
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
          /** An ImageBitmap's or a canvas's size. */
          width?: number;
          height?: number;
        },
        init?: { timestamp?: number },
      ) {
        this.displayWidth = source.displayWidth ?? source.width ?? 1280;
        this.displayHeight = source.displayHeight ?? source.height ?? 800;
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
    const bitmaps: Array<{ type: string; closed: boolean }> = [];
    vi.stubGlobal("createImageBitmap", async (blob: Blob) => {
      const seen = { type: blob.type, closed: false };
      bitmaps.push(seen);
      return { width: 1600, height: 1000, close: () => (seen.closed = true) };
    });
    const draws: Array<{ enabled: boolean; quality: string }> = [];
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        readonly width: number;
        readonly height: number;
        constructor(width: number, height: number) {
          this.width = width;
          this.height = height;
        }
        getContext() {
          return {
            imageSmoothingEnabled: false,
            imageSmoothingQuality: "low",
            drawImage() {
              draws.push({
                enabled: this.imageSmoothingEnabled,
                quality: this.imageSmoothingQuality,
              });
            },
          };
        }
        async convertToBlob() {
          return new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" });
        }
      },
    );

    const posted: MediaRecord[] = [];
    const uplinkPort = Object.assign(new EventTarget(), {
      onmessage: null as ((event: { data: unknown }) => void) | null,
      onmessageerror: null as (() => void) | null,
      postMessage: (raw: Uint8Array) => {
        posted.push(decodeMediaRecord(raw));
      },
      start: vi.fn(),
      close: vi.fn(),
    });

    let controller!: ReadableStreamDefaultController<VideoFrame>;
    const readable = new ReadableStream<VideoFrame>({
      start(c) {
        controller = c;
      },
    });

    return {
      workerEvents,
      encoders,
      bitmaps,
      draws,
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

  it("opens the uplink before starting and stops when the remote port closes", async () => {
    const env = setupEnvironment();
    const worker = new StreamEncoderWorker({
      type: "start",
      captureId: 101,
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
      expect(env.uplinkPort.start).toHaveBeenCalledOnce();
      expect(env.posted).toEqual([
        expect.objectContaining({ type: MediaRecordType.OPEN, stream: 4 }),
      ]);
      expect(env.workerEvents).toEqual([{ type: "started", captureId: 101 }]);
      env.uplinkPort.dispatchEvent(new Event("close"));
      env.uplinkPort.dispatchEvent(new Event("close"));
      expect(env.workerEvents).toEqual([
        { type: "started", captureId: 101 },
        { type: "fatal", captureId: 101, reason: "uplink-port-closed" },
      ]);
      await vi.waitFor(() => expect(env.uplinkPort.close).toHaveBeenCalledOnce());
    } finally {
      await worker.stop();
    }
  });

  it("P1-2: discards in-flight pre-updateConfig hardware chunks instead of stamping them with the new wire epoch", async () => {
    const env = setupEnvironment();
    const worker = new StreamEncoderWorker({
      type: "start",
      captureId: 104,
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

      // A new geometry revision outdates the retained frame, so it is not re-encoded: the next
      // real frame is the keyframe, under epoch2.
      expect(env.encoders[0]!.encoded).toHaveLength(1);
      env.enqueueFrame(1280, 800, 2_000);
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
      captureId: 105,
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
      expect(env.workerEvents).toEqual([{ type: "started", captureId: 105 }]);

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
        captureId: 106,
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

  it("caps capture at the stream's frame rate, following each RATE that changes it", () => {
    const env = setupEnvironment();
    const worker = new StreamEncoderWorker({
      type: "start",
      captureId: 108,
      stream: 8,
      epoch: 1,
      maxLongSide: 2560,
      maxBitrateBps: 4_000_000,
      maxFps: 30,
      config: {
        viewportWidth: 1280,
        viewportHeight: 800,
        deviceScaleFactor: 1,
        geometryRevision: 1,
      },
      readable: env.readable,
      uplinkPort: env.uplinkPort as unknown as MessagePort,
    });
    const rate = (maxFps: number) =>
      env.uplinkPort.onmessage?.({
        data: encodeRateRecord({ stream: 8, maxLongSide: 0, maxBitrateBps: 0, maxFps }),
      });
    try {
      rate(30);
      rate(0);
      expect(env.workerEvents).toEqual([{ type: "started", captureId: 108 }]);
      rate(60);
      rate(60);
      rate(15);
      expect(env.workerEvents).toEqual([
        { type: "started", captureId: 108 },
        { type: "capture-rate", captureId: 108, maxFps: 60 },
        { type: "capture-rate", captureId: 108, maxFps: 15 },
      ]);
    } finally {
      void worker.stop();
    }
  });

  describe("its last picture", () => {
    const config = {
      viewportWidth: 1280,
      viewportHeight: 800,
      deviceScaleFactor: 1,
      geometryRevision: 1,
    };
    const start = (env: ReturnType<typeof setupEnvironment>, maxLongSide = 2560) =>
      new StreamEncoderWorker({
        type: "start",
        captureId: 107,
        stream: 7,
        epoch: 1,
        maxLongSide,
        maxBitrateBps: 4_000_000,
        maxFps: 60,
        config,
        readable: env.readable,
        uplinkPort: env.uplinkPort as unknown as MessagePort,
      });
    const output = (
      env: ReturnType<typeof setupEnvironment>,
      type: "key" | "delta",
      byteLength = 6,
    ) =>
      env.encoders.at(-1)!.emitChunk({
        type,
        timestamp: 0,
        byteLength,
        copyTo(dest) {
          dest.set([0, 0, 0, 1, 0x65, 0x33]);
        },
      });
    const pictures = (env: ReturnType<typeof setupEnvironment>) =>
      env.workerEvents.filter((event) => (event as { type?: string }).type === "picture");

    it("immediately refreshes a retained picture when RATE improves its bitrate", async () => {
      vi.useFakeTimers();
      const env = setupEnvironment();
      const worker = start(env);
      const ack = (sequence: number) =>
        env.uplinkPort.onmessage?.({ data: encodeAckRecord(7, 0x1_0001, sequence) });
      try {
        env.enqueueFrame(1280, 800, 1_000);
        await vi.advanceTimersByTimeAsync(0);
        const encoder = env.encoders[0]!;
        expect(encoder.configurations.at(-1)?.bitrate).toBe(4_000_000);
        output(env, "key");
        ack(1);

        await vi.advanceTimersByTimeAsync(100);
        expect(encoder.encoded).toHaveLength(2);
        output(env, "delta");
        ack(2);
        await vi.advanceTimersByTimeAsync(1_200);
        expect(encoder.encoded).toHaveLength(2);

        env.uplinkPort.onmessage?.({
          data: encodeRateRecord({
            stream: 7,
            maxLongSide: 2560,
            maxBitrateBps: 6_000_000,
            maxFps: 60,
          }),
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(env.encoders).toHaveLength(1);
        expect(encoder.configurations.at(-1)?.bitrate).toBe(6_000_000);
        expect(encoder.encoded).toHaveLength(3);
        expect(encoder.encoded[2]!.timestamp).toBeGreaterThan(encoder.encoded[1]!.timestamp);
        output(env, "delta");
        ack(3);
        await vi.advanceTimersByTimeAsync(100);
        expect(encoder.encoded).toHaveLength(4);
        output(env, "delta");
        ack(4);
        const last = env.posted.findLast((record) => record.type === MediaRecordType.FRAME);
        expect(last!.header.flags & MediaFrameFlags.REFINE).toBe(MediaFrameFlags.REFINE);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(encoder.encoded).toHaveLength(4);
      } finally {
        await worker.stop();
        vi.useRealTimers();
      }
    });

    it("bounds refine work even when every delta stays above the convergence threshold", async () => {
      vi.useFakeTimers();
      const env = setupEnvironment();
      const worker = start(env);
      const ack = (sequence: number) =>
        env.uplinkPort.onmessage?.({ data: encodeAckRecord(7, 0x1_0001, sequence) });
      try {
        env.enqueueFrame(1280, 800, 1_000);
        await vi.advanceTimersByTimeAsync(0);
        const encoder = env.encoders[0]!;
        output(env, "key");
        ack(1);
        for (const [index, elapsed] of [100, 150, 350, 600].entries()) {
          await vi.advanceTimersByTimeAsync(elapsed - 1);
          expect(encoder.encoded).toHaveLength(index + 1);
          await vi.advanceTimersByTimeAsync(1);
          expect(encoder.encoded).toHaveLength(index + 2);
          output(env, "delta", 2_049);
          ack(index + 2);
        }
        await vi.advanceTimersByTimeAsync(2_000);
        expect(encoder.encoded).toHaveLength(5);
      } finally {
        await worker.stop();
        vi.useRealTimers();
      }
    });

    it("does not spend refine attempts while a source frame waits on credit past 1.2s", async () => {
      vi.useFakeTimers();
      const env = setupEnvironment();
      const worker = start(env);
      const ack = (sequence: number) =>
        env.uplinkPort.onmessage?.({ data: encodeAckRecord(7, 0x1_0001, sequence) });
      try {
        env.enqueueFrame(1280, 800, 1_000);
        await vi.advanceTimersByTimeAsync(0);
        const encoder = env.encoders[0]!;
        // Fill credit completely so the next source frame waits in #pending.
        output(env, "key", 1_100_000);
        env.enqueueFrame(1280, 800, 2_000);
        await vi.advanceTimersByTimeAsync(1_500);
        expect(encoder.encoded).toHaveLength(1);

        // Once credit opens via ACK, the waiting source frame encodes AND starts its refine burst.
        ack(1);
        await vi.advanceTimersByTimeAsync(0);
        expect(encoder.encoded).toHaveLength(2);
        // Fill credit again on the source frame so the first refine pass also defers past 1.2s.
        output(env, "delta", 1_100_000);
        await vi.advanceTimersByTimeAsync(1_500);
        expect(encoder.encoded).toHaveLength(2);

        // Once ACK arrives, the deferred refine pass runs and sharpens the static page.
        ack(2);
        await vi.advanceTimersByTimeAsync(0);
        expect(encoder.encoded).toHaveLength(3);
        output(env, "delta", 6);
        ack(3);
        const last = env.posted.findLast((record) => record.type === MediaRecordType.FRAME);
        expect(last!.header.flags & MediaFrameFlags.REFINE).toBe(MediaFrameFlags.REFINE);
      } finally {
        await worker.stop();
        vi.useRealTimers();
      }
    });

    it("refines a downscaled static page within its frame budget and waits for quiescence to post", async () => {
      vi.useFakeTimers();
      const env = setupEnvironment();
      const worker = start(env);
      const ack = (epoch: number, sequence: number) =>
        env.uplinkPort.onmessage?.({ data: encodeAckRecord(7, epoch, sequence) });
      const posters = () => env.posted.filter((record) => record.type === MediaRecordType.POSTER);
      const epoch1 = 0x1_0001;
      const epoch2 = 0x1_0002;
      try {
        env.enqueueFrame(1280, 800, 1_000);
        await vi.advanceTimersByTimeAsync(0);
        output(env, "key");
        ack(epoch1, 1);
        await vi.advanceTimersByTimeAsync(100);
        output(env, "delta");
        ack(epoch1, 2);
        expect(posters()).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1_100);
        expect(posters()).toHaveLength(1);

        env.uplinkPort.onmessage?.({
          data: encodeRateRecord({
            stream: 7,
            maxLongSide: 640,
            maxBitrateBps: 150_000,
            maxFps: 10,
          }),
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(env.encoders).toHaveLength(2);
        const encoder = env.encoders[1]!;
        expect(encoder.encoded).toMatchObject([{ keyFrame: true }]);
        expect(encoder.configurations.at(-1)).toMatchObject({
          width: 640,
          bitrate: 150_000,
          framerate: 10,
        });
        output(env, "key");
        ack(epoch2, 1);

        await vi.advanceTimersByTimeAsync(100);
        expect(encoder.encoded).toHaveLength(2);
        output(env, "delta", 600);
        ack(epoch2, 2);
        await vi.advanceTimersByTimeAsync(150);
        expect(encoder.encoded).toHaveLength(3);
        output(env, "delta", 400);
        ack(epoch2, 3);
        await vi.advanceTimersByTimeAsync(949);
        expect(encoder.encoded).toHaveLength(3);
        expect(posters()).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(posters()).toHaveLength(2);
      } finally {
        await worker.stop();
        vi.useRealTimers();
      }
    });

    it("coalesces small bitrate decreases until the encoder's deadband is crossed", async () => {
      vi.useFakeTimers();
      const env = setupEnvironment();
      const worker = start(env);
      const encodeAt = async (maxBitrateBps: number) => {
        await vi.advanceTimersByTimeAsync(50);
        env.uplinkPort.onmessage?.({
          data: encodeRateRecord({ stream: 7, maxBitrateBps, maxLongSide: 0, maxFps: 60 }),
        });
        env.enqueueFrame(1280, 800, 1_000 + performance.now() * 1_000);
        await vi.advanceTimersByTimeAsync(0);
      };
      try {
        await encodeAt(4_000_000);
        output(env, "key");
        env.uplinkPort.onmessage?.({ data: encodeAckRecord(7, 0x1_0001, 1) });
        const encoder = env.encoders[0]!;
        await encodeAt(3_960_000);
        output(env, "delta");
        env.uplinkPort.onmessage?.({ data: encodeAckRecord(7, 0x1_0001, 2) });
        expect(encoder.configurations.map((config) => config.bitrate)).toEqual([4_000_000]);
        await encodeAt(3_800_000);
        expect(encoder.configurations.map((config) => config.bitrate)).toEqual([
          4_000_000, 3_800_000,
        ]);
      } finally {
        await worker.stop();
        vi.useRealTimers();
      }
    });

    it("re-encodes the kept frame as an IDR at once when a keyframe is asked for", async () => {
      const env = setupEnvironment();
      const worker = start(env);
      try {
        env.enqueueFrame(1280, 800, 1_000);
        await vi.waitFor(() => expect(env.encoders[0]?.encoded.length).toBe(1));
        output(env, "key");
        expect(pictures(env)).toEqual([{ type: "picture", captureId: 107, owed: false }]);

        env.uplinkPort.onmessage?.({ data: encodeKeyReqRecord(7, (1 << 16) | 1) });
        await vi.waitFor(() => expect(env.encoders[0]!.encoded).toHaveLength(2));
        expect(env.encoders[0]!.encoded[1]!.keyFrame).toBe(true);
        output(env, "key");
        const frames = env.posted.filter((r) => r.type === MediaRecordType.FRAME);
        expect(frames).toHaveLength(2);
        // Nothing was owed, so the TabStream hears nothing of it.
        expect(pictures(env)).toHaveLength(1);
      } finally {
        await worker.stop();
      }
    });

    it("decodes a pushed still, keeps it and sends it as an IDR", async () => {
      const env = setupEnvironment();
      const worker = start(env);
      try {
        // Owed from the start: a keyframe request (a runner reconnect, a viewer's join) has
        // nothing to send and reports nothing new, so the TabStream's escalation runs on.
        env.uplinkPort.onmessage?.({ data: encodeKeyReqRecord(7, 0) });
        await Promise.resolve();
        expect(env.encoders).toHaveLength(0);
        expect(pictures(env)).toEqual([]);
        await worker.pushStill(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
        expect(env.bitmaps).toEqual([{ type: "image/jpeg", closed: true }]);
        await vi.waitFor(() => expect(env.encoders[0]?.encoded.length).toBe(1));
        expect(env.encoders[0]!.encoded[0]!.keyFrame).toBe(true);
        output(env, "key");
        const frames = env.posted.filter((r) => r.type === MediaRecordType.FRAME);
        expect(frames).toHaveLength(1);
        expect(frames[0]!.type === MediaRecordType.FRAME && frames[0]!.header.codec).toBe(
          MediaCodec.H264_ANNEX_B,
        );
        expect(pictures(env)).toEqual([{ type: "picture", captureId: 107, owed: false }]);

        // The still is now the kept picture.
        env.uplinkPort.onmessage?.({ data: encodeKeyReqRecord(7, (1 << 16) | 1) });
        await vi.waitFor(() => expect(env.encoders[0]!.encoded).toHaveLength(2));
        expect(env.encoders[0]!.encoded[1]!.keyFrame).toBe(true);
      } finally {
        await worker.stop();
      }
    });

    it("drops a still that a resize overtakes while it decodes, and stays owed", async () => {
      const env = setupEnvironment();
      const decoding = Promise.withResolvers<{ width: number; height: number; close(): void }>();
      vi.stubGlobal("createImageBitmap", () => decoding.promise);
      const worker = start(env);
      try {
        const pushed = worker.pushStill(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
        // Taken at 1280x800; the page is resized before it decodes.
        worker.updateConfig(1, { ...config, viewportWidth: 1440, viewportHeight: 900 });
        decoding.resolve({ width: 1280, height: 800, close: () => undefined });
        await pushed;
        await Promise.resolve();
        expect(env.encoders).toHaveLength(0);
        expect(env.posted.filter((r) => r.type === MediaRecordType.FRAME)).toEqual([]);
        expect(pictures(env).some((event) => (event as { owed?: boolean }).owed === false)).toBe(
          false,
        );

        // A still taken under the new config is the picture.
        vi.stubGlobal("createImageBitmap", async () => ({
          width: 1440,
          height: 900,
          close: () => undefined,
        }));
        await worker.pushStill(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
        await vi.waitFor(() => expect(env.encoders[0]?.encoded.length).toBe(1));
        expect(env.encoders[0]!.encoded[0]!.keyFrame).toBe(true);
      } finally {
        await worker.stop();
      }
    });

    it("scales a pushed still to the stream's long side, as it does real frames", async () => {
      const env = setupEnvironment();
      const worker = start(env, 800);
      try {
        // The still decodes at 1600x1000.
        await worker.pushStill(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
        await vi.waitFor(() => expect(env.encoders[0]?.encoded.length).toBe(1));
        output(env, "key");
        const config = env.posted.find((r) => r.type === MediaRecordType.CONFIG);
        expect(config?.type === MediaRecordType.CONFIG && config.body.captureWidth).toBe(800);
        expect(config?.type === MediaRecordType.CONFIG && config.body.captureHeight).toBe(500);
        const frame = env.posted.find((r) => r.type === MediaRecordType.FRAME);
        expect(frame?.type === MediaRecordType.FRAME && frame.header.width).toBe(800);
        expect(frame?.type === MediaRecordType.FRAME && frame.header.height).toBe(500);
        expect(env.draws).toEqual([{ enabled: true, quality: "high" }]);
      } finally {
        await worker.stop();
      }
    });

    it("owes a picture after a same-size navigation and never re-encodes the previous document", async () => {
      const env = setupEnvironment();
      const worker = start(env);
      try {
        env.enqueueFrame(1280, 800, 1_000);
        await vi.waitFor(() => expect(env.encoders[0]?.encoded.length).toBe(1));
        output(env, "key");

        worker.updateConfig(1, { ...config, geometryRevision: config.geometryRevision + 1 });
        expect(pictures(env).at(-1)).toEqual({ type: "picture", captureId: 107, owed: true });
        env.uplinkPort.onmessage?.({ data: encodeKeyReqRecord(7, (1 << 16) | 2) });
        await Promise.resolve();
        expect(env.encoders[0]!.encoded).toHaveLength(1);
      } finally {
        await worker.stop();
      }
    });

    it("owes a picture after a resize and never sends the old one under the new geometry", async () => {
      const env = setupEnvironment();
      const worker = start(env);
      try {
        env.enqueueFrame(1280, 800, 1_000);
        await vi.waitFor(() => expect(env.encoders[0]?.encoded.length).toBe(1));
        output(env, "key");

        worker.updateConfig(1, { ...config, viewportWidth: 1440, viewportHeight: 900 });
        expect(pictures(env).at(-1)).toEqual({ type: "picture", captureId: 107, owed: true });
        env.uplinkPort.onmessage?.({ data: encodeKeyReqRecord(7, (1 << 16) | 2) });
        await Promise.resolve();
        expect(env.encoders[0]!.encoded).toHaveLength(1);
        expect(pictures(env)).toHaveLength(2);

        // The post-resize frame replaces it and is the picture owed.
        env.enqueueFrame(1440, 900, 2_000);
        // A new size configures a new encoder.
        await vi.waitFor(() => expect(env.encoders[1]?.encoded.length).toBe(1));
        expect(env.encoders[1]!.encoded[0]!.keyFrame).toBe(true);
        env.encoders[1]!.emitChunk({
          type: "key",
          timestamp: 2_000,
          byteLength: 6,
          copyTo(dest) {
            dest.set([0, 0, 0, 1, 0x65, 0x44]);
          },
        });
        expect(pictures(env).at(-1)).toEqual({ type: "picture", captureId: 107, owed: false });
        const configs = env.posted.filter((r) => r.type === MediaRecordType.CONFIG);
        const last = configs.at(-1);
        expect(last?.type === MediaRecordType.CONFIG && last.body.viewportWidth).toBe(1440);
        expect(last?.type === MediaRecordType.CONFIG && last.body.captureWidth).toBe(1440);
      } finally {
        await worker.stop();
      }
    });
  });
});
