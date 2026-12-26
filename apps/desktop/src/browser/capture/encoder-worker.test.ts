import {
  TabStream,
  type PageMediaStartRequest,
  type SurfaceBinding,
} from "@opensteer/browser-runtime-core";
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
    const isConfigSupported = vi.fn(async (_config: VideoEncoderConfig) => ({ supported: true }));
    class FakeVideoEncoder {
      static isConfigSupported(config: VideoEncoderConfig) {
        return isConfigSupported(config);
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
    const canvases: Array<{ width: number; height: number }> = [];
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        width: number;
        height: number;
        constructor(width: number, height: number) {
          this.width = width;
          this.height = height;
          canvases.push(this);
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
      isConfigSupported,
      canvases,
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
      closeReadable() {
        controller.close();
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

  it("P1-2: discards in-flight pre-updateConfig hardware chunks and reuses the epoch that carried no frame", async () => {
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
      // CONFIG waits for the IDR it describes.
      expect(env.posted.map((r) => r.type)).toEqual([MediaRecordType.OPEN]);

      // Before frame 1 finishes encoding, updateConfig supersedes it.
      worker.updateConfig(1, {
        viewportWidth: 1280,
        viewportHeight: 800,
        deviceScaleFactor: 1,
        geometryRevision: 2,
      });

      // Now hardware finishes the in-flight frame 1 from epoch1 -> MUST be discarded.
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
      // real frame is the keyframe.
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
      expect(frames[0]!.type === MediaRecordType.FRAME && frames[0]!.header.epoch).toBe(epoch1);
      expect(frames[0]!.type === MediaRecordType.FRAME && frames[0]!.header.sequence).toBe(1);
      const configs = env.posted.filter((r) => r.type === MediaRecordType.CONFIG);
      expect(configs.map((r) => r.body)).toEqual([
        expect.objectContaining({ epoch: epoch1, geometryRevision: 2 }),
      ]);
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
      // Oversized IDR must NOT spin-retry the same retained frame before a new frame or request arrives.
      expect(env.encoders[0]?.encoded.length).toBe(1);

      // Next source frame is forced as a keyframe so the H.264 reference chain stays intact.
      env.enqueueFrame(1280, 800, 20_000);
      await vi.waitFor(() => expect(env.encoders[0]?.encoded.length).toBe(2));
      expect(env.encoders[0]!.encoded[1]!.keyFrame).toBe(true);

      // Emit a valid IDR to establish the epoch, then simulate an oversized mid-epoch IDR with
      // an already-queued delta behind it: the queued delta must be dropped until a fresh IDR emits.
      env.encoders[0]!.emitChunk({
        type: "key",
        timestamp: env.encoders[0]!.encoded[1]!.timestamp,
        byteLength: 500,
        copyTo(dest) {
          dest.fill(0x11);
        },
      });
      const framesAfterFirstIdr = env.posted.filter((r) => r.type === MediaRecordType.FRAME);
      expect(framesAfterFirstIdr).toHaveLength(1);

      env.uplinkPort.onmessage?.({ data: encodeKeyReqRecord(5, (1 << 16) | 1) });
      await vi.waitFor(() => expect(env.encoders[0]?.encoded.length).toBe(3));
      const midIdrTs = env.encoders[0]!.encoded[2]!.timestamp;
      env.enqueueFrame(1280, 800, 40_000);
      await vi.waitFor(() => expect(env.encoders[0]?.encoded.length).toBe(4));
      const queuedDeltaTs = env.encoders[0]!.encoded[3]!.timestamp;

      // Drop the mid-epoch IDR as oversized, then emit the already-queued delta.
      env.encoders[0]!.emitChunk({
        type: "key",
        timestamp: midIdrTs,
        byteLength: MEDIA_MAX_FRAME_PAYLOAD_BYTES + 1,
        copyTo() {
          throw new Error("should not copy oversized mid-epoch IDR");
        },
      });
      env.encoders[0]!.emitChunk({
        type: "delta",
        timestamp: queuedDeltaTs,
        byteLength: 200,
        copyTo(dest) {
          dest.fill(0x22);
        },
      });
      // Queued delta must NOT have been emitted against the broken reference chain.
      expect(env.posted.filter((r) => r.type === MediaRecordType.FRAME)).toHaveLength(1);
    } finally {
      await worker.stop();
    }
  });

  it("retries a recovery IDR when a hardware encoder silently drops a mid-epoch keyframe submission", async () => {
    const env = setupEnvironment();
    const worker = new StreamEncoderWorker({
      type: "start",
      captureId: 106,
      stream: 6,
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
      // Establish live epoch with an initial valid IDR.
      env.enqueueFrame(1280, 800, 1_000);
      await vi.waitFor(() => expect(env.encoders[0]?.encoded.length).toBe(1));
      env.encoders[0]!.emitChunk({
        type: "key",
        timestamp: env.encoders[0]!.encoded[0]!.timestamp,
        byteLength: 500,
        copyTo(dest) {
          dest.fill(0x11);
        },
      });
      expect(env.posted.filter((r) => r.type === MediaRecordType.FRAME)).toHaveLength(1);

      // Request a mid-epoch recovery IDR, then queue a subsequent delta.
      env.uplinkPort.onmessage?.({ data: encodeKeyReqRecord(6, (1 << 16) | 1) });
      await vi.waitFor(() => expect(env.encoders[0]?.encoded.length).toBe(2));
      expect(env.encoders[0]!.encoded[1]!.keyFrame).toBe(true);
      env.enqueueFrame(1280, 800, 40_000);
      await vi.waitFor(() => expect(env.encoders[0]?.encoded.length).toBe(3));
      expect(env.encoders[0]!.encoded[2]!.keyFrame).toBe(false);

      // Hardware encoder silently drops encoded[1] (the recovery IDR) and outputs encoded[2] (delta).
      env.encoders[0]!.emitChunk({
        type: "delta",
        timestamp: env.encoders[0]!.encoded[2]!.timestamp,
        byteLength: 200,
        copyTo(dest) {
          dest.fill(0x22);
        },
      });

      // Worker must immediately retry a fresh IDR from the retained frame without waiting for new motion.
      await vi.waitFor(() => expect(env.encoders[0]?.encoded.length).toBe(4));
      expect(env.encoders[0]!.encoded[3]!.keyFrame).toBe(true);

      // Emitting the retry IDR satisfies the obligation cleanly.
      env.encoders[0]!.emitChunk({
        type: "key",
        timestamp: env.encoders[0]!.encoded[3]!.timestamp,
        byteLength: 500,
        copyTo(dest) {
          dest.fill(0x33);
        },
      });
      const frames = env.posted.filter((r) => r.type === MediaRecordType.FRAME);
      expect(frames.some((r) => r.type === MediaRecordType.FRAME && r.header.sequence === 3)).toBe(
        true,
      );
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
    const rate = (maxFps: number, maxLongSide = 0) =>
      env.uplinkPort.onmessage?.({
        data: encodeRateRecord({ stream: 8, maxLongSide, maxBitrateBps: 0, maxFps }),
      });
    try {
      rate(30);
      rate(0);
      expect(env.workerEvents).toEqual([{ type: "started", captureId: 108 }]);
      rate(60);
      rate(60);
      rate(15, 1600);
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
    const start = (
      env: ReturnType<typeof setupEnvironment>,
      maxLongSide = 2560,
      initialConfig = config,
    ) =>
      new StreamEncoderWorker({
        type: "start",
        captureId: 107,
        stream: 7,
        epoch: 1,
        maxLongSide,
        maxBitrateBps: 4_000_000,
        maxFps: 60,
        config: initialConfig,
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

    it.each(["navigation", "before first picture", "pending output"])(
      "settles warm TabStream debt on %s and rejoins on the current page",
      async (scenario) => {
        vi.useFakeTimers();
        const env = setupEnvironment();
        const captureViewport = vi.fn(async () => ({ data: Buffer.alloc(0) }));
        const surface = { id: "tab_warm" as SurfaceBinding["surface"]["id"], geometryRevision: 1 };
        const startCapture = vi.fn(async (request: PageMediaStartRequest) => {
          vi.stubGlobal("self", {
            postMessage: (event: { type: string; owed: boolean }) => {
              if (event.type === "picture") request.onPicture(event.owed);
            },
          });
          const worker = start(env);
          return {
            nudge: () => {},
            pushStill: () => {},
            updateConfig: worker.updateConfig.bind(worker),
            close: () => worker.stop(),
          };
        });
        const binding = {
          surface,
          cdp: { rasterScale: 1 },
          page: { captureViewport, media: { start: startCapture } },
        } as unknown as SurfaceBinding;
        const tab = new TabStream({
          stream: 7,
          surfaceId: surface.id,
          readBinding: () => binding,
          readViewport: () => ({ width: 1280, height: 800 }),
          subscribeLedger: () => () => {},
        });
        const budget = { maxLongSide: 2560, maxBitrateBps: 4_000_000, maxFps: 60 };
        const rate = (maxFps: number) =>
          env.uplinkPort.onmessage?.({ data: encodeRateRecord({ ...budget, stream: 7, maxFps }) });
        const sample = async (timestamp: number) => {
          env.enqueueFrame(1280, 800, timestamp);
          await vi.advanceTimersByTimeAsync(0);
        };
        try {
          tab.start(budget);
          await vi.advanceTimersByTimeAsync(0);
          if (scenario !== "before first picture") await sample(1000);
          if (scenario === "navigation") {
            output(env, "key");
            // MediaHub immediately returns producer credit for the pre-navigation key.
            env.uplinkPort.onmessage?.({ data: encodeAckRecord(7, 65537, 1) });
          }
          rate(1);
          const before = env.encoders.flatMap((e) => e.encoded).length;
          if (scenario === "navigation") {
            surface.geometryRevision++;
            tab.reconcile();
            await vi.advanceTimersByTimeAsync(20);
          }
          if (scenario !== "pending output") await sample(90000);
          await vi.advanceTimersByTimeAsync(4000);
          expect(startCapture).toHaveBeenCalledOnce();
          expect(captureViewport).not.toHaveBeenCalled();
          expect(env.encoders.flatMap((e) => e.encoded)).toHaveLength(before);
          rate(60);
          env.uplinkPort.onmessage?.({ data: encodeKeyReqRecord(7, 65537) });
          await vi.advanceTimersByTimeAsync(0);
          expect(env.encoders.flatMap((e) => e.encoded)).toHaveLength(before + 1);
          const key = env.encoders.at(-1)!.encoded.at(-1)!;
          expect(key.keyFrame).toBe(true);
          if (scenario !== "pending output") expect(key.timestamp).toBe(90000);
          output(env, "key");
          if (scenario === "navigation")
            expect(env.posted.at(-2)).toMatchObject({
              type: MediaRecordType.CONFIG,
              body: { geometryRevision: 2 },
            });
          expect(env.posted.at(-1)).toMatchObject({
            type: MediaRecordType.FRAME,
            header: { flags: MediaFrameFlags.KEY },
          });
        } finally {
          await tab.close();
          vi.useRealTimers();
        }
      },
    );

    it("preserves the original resize deadline across revisions with the same target", async () => {
      vi.useFakeTimers();
      const env = setupEnvironment();
      const worker = start(env, 2560, { ...config, viewportWidth: 800, viewportHeight: 600 });
      try {
        env.enqueueFrame(800, 600, 1_000);
        await vi.advanceTimersByTimeAsync(0);
        output(env, "key");
        const target = { ...config, viewportWidth: 1200, viewportHeight: 600 };
        worker.updateConfig(2, { ...target, geometryRevision: 2 });
        await vi.advanceTimersByTimeAsync(80);
        worker.updateConfig(3, { ...target, geometryRevision: 3 });
        await vi.advanceTimersByTimeAsync(69);
        env.enqueueFrame(800, 600, 150_000);
        await vi.advanceTimersByTimeAsync(0);
        expect(env.encoders[0]!.encoded).toHaveLength(1);
        expect(env.posted.filter((r) => r.type === MediaRecordType.CONFIG)).toHaveLength(1);
        // A clamped raster is accepted at the first deadline, not 150 ms after revision 3.
        await vi.advanceTimersByTimeAsync(1);
        env.enqueueFrame(1100, 550, 151_000);
        await vi.advanceTimersByTimeAsync(0);
        output(env, "key");
        expect(env.posted.findLast((r) => r.type === MediaRecordType.CONFIG)?.body).toMatchObject({
          geometryRevision: 3,
          captureWidth: 1100,
          captureHeight: 550,
        });
      } finally {
        await worker.stop();
        vi.useRealTimers();
      }
    });

    it("preempts the poster deadline to refine new activity after 100 ms", async () => {
      vi.useFakeTimers();
      const env = setupEnvironment();
      const worker = start(env);
      try {
        env.enqueueFrame(1280, 800, 1_000);
        await vi.advanceTimersByTimeAsync(0);
        output(env, "key");
        await vi.advanceTimersByTimeAsync(100);
        output(env, "delta");
        await vi.advanceTimersByTimeAsync(50);
        env.enqueueFrame(1280, 800, 151_000);
        await vi.advanceTimersByTimeAsync(0);
        output(env, "delta");
        const encoder = env.encoders[0]!;
        await vi.advanceTimersByTimeAsync(99);
        expect(encoder.encoded).toHaveLength(3);
        await vi.advanceTimersByTimeAsync(1);
        expect(encoder.encoded).toHaveLength(4);
        output(env, "delta");
        const last = env.posted.findLast((r) => r.type === MediaRecordType.FRAME);
        expect(last!.header.flags & MediaFrameFlags.REFINE).toBe(MediaFrameFlags.REFINE);
      } finally {
        await worker.stop();
        vi.useRealTimers();
      }
    });

    it("leaves a settled encoder alone when RATE gives the same even output size", async () => {
      vi.useFakeTimers();
      const env = setupEnvironment();
      const worker = start(env);
      try {
        env.enqueueFrame(1280, 800, 1_000);
        await vi.advanceTimersByTimeAsync(0);
        output(env, "key");
        env.uplinkPort.onmessage?.({ data: encodeAckRecord(7, 0x1_0001, 1) });
        await vi.advanceTimersByTimeAsync(100);
        output(env, "delta");
        env.uplinkPort.onmessage?.({ data: encodeAckRecord(7, 0x1_0001, 2) });
        await vi.advanceTimersByTimeAsync(1_200);
        for (const maxLongSide of [1920, 1281, 1280]) {
          env.uplinkPort.onmessage?.({
            data: encodeRateRecord({
              stream: 7,
              maxLongSide,
              maxBitrateBps: 4_000_000,
              maxFps: 60,
            }),
          });
          await vi.advanceTimersByTimeAsync(100);
        }
        expect(env.encoders).toHaveLength(1);
        expect(env.encoders[0]!.configurations).toHaveLength(1);
        expect(env.encoders[0]!.encoded).toHaveLength(2);
      } finally {
        await worker.stop();
        vi.useRealTimers();
      }
    });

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
        expect(env.encoders[0]?.configurations[0]).toMatchObject({ width: 800, height: 500 });
        // Downscaling is performed directly inside WebCodecs VideoEncoder without 2D OffscreenCanvas readback.
        expect(env.draws).toEqual([]);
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

  describe("stream stability", () => {
    const config = {
      viewportWidth: 1280,
      viewportHeight: 800,
      deviceScaleFactor: 1,
      geometryRevision: 1,
      captureRevision: 1,
    };
    const epoch1 = 0x1_0001;

    async function live() {
      vi.useFakeTimers();
      const env = setupEnvironment();
      const worker = new StreamEncoderWorker({
        type: "start",
        captureId: 301,
        stream: 31,
        epoch: 1,
        maxLongSide: 2560,
        maxBitrateBps: 4_000_000,
        maxFps: 60,
        config,
        readable: env.readable,
        uplinkPort: env.uplinkPort as unknown as MessagePort,
      });
      /** Finishes the oldest encode, as the IDR or delta it was submitted as. */
      const output = (byteLength = 20_000) => {
        const encoder = env.encoders.at(-1)!;
        const submitted = encoder.encoded[encoder.encoded.length - encoder.encodeQueueSize]!;
        encoder.emitChunk({
          type: submitted.keyFrame ? "key" : "delta",
          timestamp: submitted.timestamp,
          byteLength,
          copyTo: (dest) => dest.set([0, 0, 0, 1, submitted.keyFrame ? 0x65 : 0x41]),
        });
        const frame = env.posted.at(-1);
        if (frame?.type === MediaRecordType.FRAME)
          env.uplinkPort.onmessage?.({
            data: encodeAckRecord(31, frame.header.epoch, frame.header.sequence),
          });
      };
      const frame = async (width = 1280, height = 800) => {
        await vi.advanceTimersByTimeAsync(20);
        env.enqueueFrame(width, height, Math.round(performance.now() * 1_000));
        await vi.advanceTimersByTimeAsync(0);
      };
      const keyRequest = (epoch = epoch1) =>
        env.uplinkPort.onmessage?.({ data: encodeKeyReqRecord(31, epoch) });
      /** The wire as `OPEN`, `CONFIG <epoch>/<geometry>`, `KEY|DELTA|REFINE <epoch>#<sequence>`. */
      const wire = () =>
        env.posted.map((r) => {
          if (r.type === MediaRecordType.CONFIG)
            return `CONFIG ${r.body.epoch - 0x1_0000}/${r.body.captureRevision}`;
          if (r.type !== MediaRecordType.FRAME)
            return r.type === MediaRecordType.OPEN ? "OPEN" : "OTHER";
          const kind =
            r.header.flags & MediaFrameFlags.KEY
              ? "KEY"
              : r.header.flags & MediaFrameFlags.REFINE
                ? "REFINE"
                : "DELTA";
          return `${kind} ${r.header.epoch - 0x1_0000}#${r.header.sequence}`;
        });
      const churn = () =>
        env.workerEvents.filter((e) => (e as { kind?: string }).kind === "stream-churn");
      const stop = async () => {
        await worker.stop();
        vi.useRealTimers();
      };
      await frame();
      return { env, worker, output, frame, keyRequest, wire, churn, stop };
    }

    it("sleeps after output and serves the retained warm picture on rejoin", async () => {
      const s = await live();
      try {
        const rate = (maxFps: number) =>
          s.env.uplinkPort.onmessage?.({
            data: encodeRateRecord({
              stream: 31,
              maxLongSide: 2560,
              maxBitrateBps: 4_000_000,
              maxFps,
            }),
          });
        s.output();
        rate(1);
        const encoder = s.env.encoders.at(-1)!;
        for (let i = 0; i < 10; i++) {
          await vi.advanceTimersByTimeAsync(980);
          await s.frame();
        }
        expect(encoder.encoded).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);
        rate(60);
        s.keyRequest();
        await vi.advanceTimersByTimeAsync(0);
        expect(encoder.encoded.at(-1)).toMatchObject({ keyFrame: true });
        expect(encoder.encoded.length).toBeGreaterThan(1);
        expect(s.env.encoders).toHaveLength(1);
      } finally {
        await s.stop();
      }
    });

    it("sends one CONFIG with its IDR however many updates supersede the encode", async () => {
      const s = await live();
      try {
        // Nothing was sent on epoch 1 yet: updates supersede the encode and keep the epoch.
        s.worker.updateConfig(1, { ...config, captureRevision: 2 });
        s.worker.updateConfig(2, { ...config, captureRevision: 3 });
        await vi.advanceTimersByTimeAsync(0);
        while (s.env.encoders[0]!.encodeQueueSize > 0) s.output();
        expect(s.wire()).toEqual(["OPEN", "CONFIG 1/3", "KEY 1#1"]);

        // Epoch 1 has carried a frame: the next update starts epoch 2, and the two that
        // supersede it before its IDR reuse it.
        for (const captureRevision of [4, 5, 6])
          s.worker.updateConfig(captureRevision, { ...config, captureRevision });
        await vi.advanceTimersByTimeAsync(0);
        while (s.env.encoders[0]!.encodeQueueSize > 0) s.output();
        expect(s.wire().slice(3)).toEqual(["CONFIG 2/6", "KEY 2#1"]);
        expect(s.env.encoders).toHaveLength(1);
      } finally {
        await s.stop();
      }
    });

    it("leaves no CONFIG behind when the encoder fails before the IDR of a new epoch", async () => {
      const s = await live();
      try {
        s.output();
        s.worker.updateConfig(1, { ...config, captureRevision: 2 });
        await vi.advanceTimersByTimeAsync(0);
        s.env.encoders[0]!.emitError(new Error("hardware lost"));
        await vi.advanceTimersByTimeAsync(0);
        expect(s.env.encoders).toHaveLength(2);
        expect(s.wire()).toEqual(["OPEN", "CONFIG 1/1", "KEY 1#1"]);
        s.output();
        expect(s.wire().slice(3)).toEqual(["CONFIG 2/2", "KEY 2#1"]);
      } finally {
        await s.stop();
      }
    });

    it("never opens an epoch with a delta, and asks for the IDR that was lost", async () => {
      const s = await live();
      try {
        await s.frame();
        const encoder = s.env.encoders[0]!;
        // The hardware drops the IDR and delivers the delta that followed it.
        encoder.encodeQueueSize = 1;
        s.output();
        expect(s.wire()).toEqual(["OPEN"]);
        // The worker retries the dropped IDR from its retained frame immediately.
        expect(encoder.encoded.at(-1)!.keyFrame).toBe(true);
        s.output();
        expect(s.wire()).toEqual(["OPEN", "CONFIG 1/1", "KEY 1#1"]);
      } finally {
        await s.stop();
      }
    });

    it("answers an uplink reconnect with CONFIG and an IDR, not the delta in flight", async () => {
      const s = await live();
      try {
        s.output();
        await s.frame();
        s.keyRequest(0);
        await vi.advanceTimersByTimeAsync(0);
        expect(s.env.encoders[0]!.encoded.map((e) => e.keyFrame)).toEqual([true, false, true]);
        s.output();
        s.output();
        expect(s.wire().slice(3)).toEqual(["OPEN", "CONFIG 1/1", "KEY 1#2"]);
        await s.frame();
        s.output();
        expect(s.wire().at(-1)).toBe("DELTA 1#3");
        expect(s.env.encoders[0]!.encoded).toHaveLength(4);
      } finally {
        await s.stop();
      }
    });

    it("starts a new epoch when the coded size changes after a reconnect", async () => {
      const s = await live();
      try {
        s.output();
        // The reconnect owes a CONFIG for epoch 1, whose frames had the old coded size.
        s.keyRequest(0);
        await s.frame(1440, 600);
        s.output();
        expect(s.wire().slice(-2)).toEqual(["CONFIG 2/1", "KEY 2#1"]);
      } finally {
        await s.stop();
      }
    });

    it("answers requests with the IDR already in flight and never refines during motion", async () => {
      const s = await live();
      try {
        s.output();
        const encoder = s.env.encoders[0]!;
        for (let i = 0; i < 30; i += 1) {
          await s.frame();
          if (i % 10 === 5) {
            s.keyRequest();
            s.keyRequest();
            s.keyRequest();
          }
          await vi.advanceTimersByTimeAsync(0);
          while (encoder.encodeQueueSize > 0) s.output();
        }
        const sent = s.wire();
        expect(sent.filter((r) => r.startsWith("KEY"))).toHaveLength(4);
        expect(sent.filter((r) => r.startsWith("REFINE"))).toHaveLength(0);
        // Motion over, the page sharpens once.
        await vi.advanceTimersByTimeAsync(100);
        s.output(200);
        await vi.advanceTimersByTimeAsync(3_000);
        expect(s.wire().filter((r) => r.startsWith("REFINE"))).toHaveLength(1);
      } finally {
        await s.stop();
      }
    });

    it("keeps its encoder and picture when a resize rounds to the same coded size", async () => {
      const s = await live();
      try {
        s.output();
        s.worker.updateConfig(1, { ...config, viewportWidth: 1281, captureRevision: 2 });
        // The kept picture goes out at once under the new geometry: nothing is owed.
        s.output();
        expect(s.wire().slice(3)).toEqual(["CONFIG 2/2", "KEY 2#1"]);
        await s.frame(1281, 800);
        s.output();
        expect(s.wire().at(-1)).toBe("DELTA 2#2");
        expect(s.env.encoders).toHaveLength(1);
        expect(s.env.workerEvents).not.toContainEqual(expect.objectContaining({ owed: true }));
      } finally {
        await s.stop();
      }
    });

    it("rides out a 2 px resize on the same encoder and adopts it once it lasts", async () => {
      const s = await live();
      try {
        s.output();
        const resized = { ...config, viewportWidth: 1282, geometryRevision: 2 };
        s.worker.updateConfig(1, resized);
        await s.frame(1282, 800);
        s.output();
        expect(s.env.encoders).toHaveLength(1);
        for (let i = 0; i < 80; i += 1) {
          await s.frame(1282, 800);
          while (s.env.encoders.at(-1)!.encodeQueueSize > 0) s.output();
        }
        expect(s.env.encoders).toHaveLength(2);
        expect(s.env.encoders[1]!.configurations[0]).toMatchObject({ width: 1282, height: 800 });
      } finally {
        await s.stop();
      }
    });

    it("reports a burst of keyframe requests once, with the session's totals", async () => {
      const s = await live();
      try {
        s.output(100);
        for (let i = 0; i < 3; i += 1) {
          s.keyRequest();
          s.output();
        }
        // Spread out, three more never make a burst.
        for (let i = 0; i < 3; i += 1) {
          // The encoder keeps up with the refinement of the resting page meanwhile.
          for (let elapsed = 0; elapsed <= 5_000; elapsed += 100) {
            await vi.advanceTimersByTimeAsync(100);
            while (s.env.encoders[0]!.encodeQueueSize > 0) s.output();
          }
          s.keyRequest();
          s.output();
        }
        expect(s.churn()).toEqual([]);
        for (let i = 0; i < 8; i += 1) s.keyRequest();
        expect(s.churn()).toEqual([
          {
            type: "diagnostic",
            kind: "stream-churn",
            captureId: 301,
            recreationsInWindow: 0,
            keyRequestsInWindow: 4,
            initialEncoders: 1,
            dimensionChanges: 0,
            recoveries: 0,
            keyRequests: 9,
            idrs: 7,
            blankIdrs: 1,
            width: 1280,
            height: 800,
          },
        ]);
      } finally {
        await s.stop();
      }
    });

    it("reports encoders recreated by a resize storm, but not a single resize", async () => {
      const s = await live();
      try {
        s.output();
        for (const [index, width] of [1400, 1500, 1600].entries()) {
          expect(s.churn()).toEqual([]);
          s.worker.updateConfig(index + 1, { ...config, viewportWidth: width });
          await s.frame(width, 800);
          s.output();
        }
        expect(s.churn()).toEqual([
          expect.objectContaining({ recreationsInWindow: 3, dimensionChanges: 3, recoveries: 0 }),
        ]);
      } finally {
        await s.stop();
      }
    });
  });

  it("matches metadata by timestamp when hardware drops a frame and prunes stale entries cleanly", async () => {
    vi.useFakeTimers();
    const env = setupEnvironment();
    const worker = new StreamEncoderWorker({
      type: "start",
      captureId: 201,
      stream: 11,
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
      // Frames 1 and 2 are both queued inside VideoEncoder (encodeQueueSize = 2).
      env.enqueueFrame(1280, 800, 10_000);
      await vi.advanceTimersByTimeAsync(0);
      const encoder = env.encoders[0]!;
      expect(encoder.configurations).toHaveLength(1);
      expect(encoder.encodeQueueSize).toBe(1);

      await vi.advanceTimersByTimeAsync(50);
      env.enqueueFrame(1280, 800, 60_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(encoder.encoded).toHaveLength(2);
      expect(encoder.encodeQueueSize).toBe(2);

      // Rate changes while queue is non-empty -> configure() waits for queue drain without interrupting queued encodes.
      env.uplinkPort.onmessage?.({
        data: encodeRateRecord({
          stream: 11,
          maxLongSide: 2560,
          maxBitrateBps: 2_000_000,
          maxFps: 60,
        }),
      });
      expect(encoder.configurations).toHaveLength(1);

      // Hardware silently drops frame 1 (ts=10_000) and outputs frame 2 (ts=60_000).
      encoder.encodeQueueSize = 1;
      encoder.emitChunk({
        type: "key",
        timestamp: 60_000,
        byteLength: 6,
        copyTo(dest) {
          dest.set([0, 0, 0, 1, 0x65, 0x77]);
        },
      });
      const frames = env.posted.filter((r) => r.type === MediaRecordType.FRAME);
      expect(frames).toHaveLength(1);
      expect(frames[0]!.type === MediaRecordType.FRAME && frames[0]!.header.ptsMicros).toBe(60_000);

      // Queue is now empty (dropped frame 1 was pruned!) -> next frame applies the deferred 2 Mbps configure().
      await vi.advanceTimersByTimeAsync(50);
      env.enqueueFrame(1280, 800, 110_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(encoder.configurations).toHaveLength(2);
      expect(encoder.configurations[1]!.bitrate).toBe(2_000_000);

      // Emit frame 3 and let the single 100ms refine converge cleanly, then advance 4s:
      // watchdog must NOT fire because dropped frame 1 (ts=10_000) was pruned cleanly!
      encoder.emitChunk({
        type: "delta",
        timestamp: 110_000,
        byteLength: 6,
        copyTo(dest) {
          dest.set([0, 0, 0, 1, 0x41, 0x88]);
        },
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(encoder.encoded).toHaveLength(4);
      encoder.emitChunk({
        type: "delta",
        timestamp: encoder.encoded[3]!.timestamp,
        byteLength: 6,
        copyTo(dest) {
          dest.set([0, 0, 0, 1, 0x41, 0x99]);
        },
      });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(env.encoders).toHaveLength(1);
      expect(
        env.workerEvents.filter((e) => (e as { type?: string }).type === "diagnostic"),
      ).toEqual([]);
    } finally {
      await worker.stop();
      vi.useRealTimers();
    }
  });

  it("recovers from encoder stalls in-place, pins software after 2 stalls, and fails only after 3 recoveries in 30s", async () => {
    vi.useFakeTimers();
    const env = setupEnvironment();
    const worker = new StreamEncoderWorker({
      type: "start",
      captureId: 202,
      stream: 12,
      epoch: 1,
      maxLongSide: 2560,
      maxBitrateBps: 8_000_000,
      maxFps: 60,
      config: {
        viewportWidth: 1280,
        viewportHeight: 800,
        deviceScaleFactor: 2,
        geometryRevision: 1,
      },
      readable: env.readable,
      uplinkPort: env.uplinkPort as unknown as MessagePort,
    });
    const diagnostics = () =>
      env.workerEvents.filter((e) => (e as { type?: string }).type === "diagnostic");
    const fatals = () => env.workerEvents.filter((e) => (e as { type?: string }).type === "fatal");

    try {
      // Initial healthy frame establishes #encoderHasProduced = true (enabling 1.2s stall threshold).
      env.enqueueFrame(2560, 1600, 1_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(env.encoders).toHaveLength(1);
      expect(env.encoders[0]!.configurations[0]).toMatchObject({
        width: 2560,
        height: 1600,
        hardwareAcceleration: "prefer-hardware",
      });
      env.encoders[0]!.emitChunk({
        type: "key",
        timestamp: 1_000,
        byteLength: 6,
        copyTo(dest) {
          dest.set([0, 0, 0, 1, 0x65, 0x01]);
        },
      });
      env.uplinkPort.onmessage?.({ data: encodeAckRecord(12, 0x1_0001, 1) });

      // Stall #1: a single frame (queueSize === 1!) wedges for >= 1200ms -> in-place HW recovery, no fatal!
      await vi.advanceTimersByTimeAsync(50);
      env.enqueueFrame(2560, 1600, 51_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(env.encoders[0]!.encodeQueueSize).toBe(1);
      await vi.advanceTimersByTimeAsync(1_600);
      expect(fatals()).toEqual([]);
      expect(env.encoders[0]!.state).toBe("closed");
      expect(env.encoders).toHaveLength(2);
      expect(env.encoders[1]!.configurations[0]).toMatchObject({
        width: 2560,
        height: 1600,
        hardwareAcceleration: "prefer-hardware",
      });
      expect(env.encoders[1]!.encoded[0]!.keyFrame).toBe(true);
      expect(diagnostics()).toEqual([
        expect.objectContaining({
          kind: "encoder-recovered",
          reason: "encoder-queue-stalled",
          softwarePinned: false,
          recoveriesInWindow: 1,
        }),
      ]);

      // Stall #2 (first frame never produces on encoder[1] -> 3000ms threshold) -> pins software + caps to 1600/30fps!
      await vi.advanceTimersByTimeAsync(3_200);
      expect(fatals()).toEqual([]);
      expect(env.encoders).toHaveLength(3);
      expect(env.encoders[2]!.configurations[0]).toMatchObject({
        width: 1600,
        height: 1000,
        framerate: 30,
        hardwareAcceleration: "prefer-software",
      });
      expect(env.workerEvents).toContainEqual({
        type: "capture-rate",
        captureId: 202,
        maxFps: 30,
      });
      expect(diagnostics()).toHaveLength(2);
      expect(diagnostics()[1]).toMatchObject({
        kind: "encoder-recovered",
        softwarePinned: true,
        recoveriesInWindow: 2,
      });

      // Stall #3 -> 3rd recovery (still software, still non-fatal).
      await vi.advanceTimersByTimeAsync(3_200);
      expect(fatals()).toEqual([]);
      expect(env.encoders).toHaveLength(4);
      expect(diagnostics()).toHaveLength(3);

      // Stall #4 within 30s -> exceeds 3-recovery budget -> emits fatal last resort.
      await vi.advanceTimersByTimeAsync(3_200);
      expect(fatals()).toEqual([
        { type: "fatal", captureId: 202, reason: "encoder-queue-stalled" },
      ]);
    } finally {
      await worker.stop();
      vi.useRealTimers();
    }
  });

  it("shrinks producer resolution via motionFirstLongSide when uplink queueing is confirmed", async () => {
    vi.useFakeTimers();
    const env = setupEnvironment();
    const worker = new StreamEncoderWorker({
      type: "start",
      captureId: 203,
      stream: 13,
      epoch: 1,
      maxLongSide: 2560,
      maxBitrateBps: 8_000_000,
      maxFps: 60,
      config: {
        viewportWidth: 1280,
        viewportHeight: 800,
        deviceScaleFactor: 2,
        geometryRevision: 1,
      },
      readable: env.readable,
      uplinkPort: env.uplinkPort as unknown as MessagePort,
    });
    try {
      // Establish baseline 20ms RTT.
      for (let i = 1; i <= 3; i += 1) {
        env.enqueueFrame(2560, 1600, i * 200_000);
        await vi.advanceTimersByTimeAsync(0);
        const enc = env.encoders.at(-1)!;
        enc.emitChunk({
          type: i === 1 ? "key" : "delta",
          timestamp: i * 200_000,
          byteLength: 500,
          copyTo(dest) {
            dest.set([0, 0, 0, 1, 0x65]);
          },
        });
        await vi.advanceTimersByTimeAsync(20);
        env.uplinkPort.onmessage?.({ data: encodeAckRecord(13, 0x1_0001, i) });
        await vi.advanceTimersByTimeAsync(180);
      }
      expect(env.encoders[0]!.configurations[0]).toMatchObject({ width: 2560, height: 1600 });

      // Simulate sustained uplink queueing (500ms ACK delays across >1.5s) so MediaUplinkRate cuts estimate.
      let seq = 4;
      for (let i = 0; i < 4; i += 1) {
        const ts = (10 + i) * 600_000;
        env.enqueueFrame(2560, 1600, ts);
        await vi.advanceTimersByTimeAsync(0);
        const enc = env.encoders.at(-1)!;
        enc.emitChunk({
          type: "delta",
          timestamp: ts,
          byteLength: 500,
          copyTo(dest) {
            dest.set([0, 0, 0, 1, 0x41]);
          },
        });
        await vi.advanceTimersByTimeAsync(500);
        env.uplinkPort.onmessage?.({ data: encodeAckRecord(13, 0x1_0001, seq++) });
        await vi.advanceTimersByTimeAsync(100);
      }

      // Next frame encodes at a shrunk 30fps-capable rung (< 2560) even without a Hub RATE reduction!
      env.enqueueFrame(2560, 1600, 99_000_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(env.encoders.length).toBeGreaterThan(1);
      expect(env.encoders.at(-1)!.configurations[0]!.width).toBeLessThan(2560);
    } finally {
      await worker.stop();
      vi.useRealTimers();
    }
  });

  it("supports trackless lock-screen still mode and seamless swapSource / detachSource without fatal", async () => {
    const env = setupEnvironment();
    const worker = new StreamEncoderWorker({
      type: "start",
      captureId: 204,
      stream: 14,
      epoch: 1,
      maxLongSide: 2560,
      maxBitrateBps: 4_000_000,
      maxFps: 60,
      config: {
        viewportWidth: 1600,
        viewportHeight: 1000,
        deviceScaleFactor: 1,
        geometryRevision: 1,
      },
      uplinkPort: env.uplinkPort as unknown as MessagePort,
    });
    try {
      expect(env.workerEvents).toEqual([{ type: "started", captureId: 204 }]);

      // Push a still while trackless -> produces normal H.264 on epoch 0x1_0001.
      await worker.pushStill(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
      await vi.waitFor(() => expect(env.encoders[0]?.encoded.length).toBe(1));
      env.encoders[0]!.emitChunk({
        type: "key",
        timestamp: env.encoders[0]!.encoded[0]!.timestamp,
        byteLength: 6,
        copyTo(dest) {
          dest.set([0, 0, 0, 1, 0x65, 0x11]);
        },
      });
      expect(env.posted.filter((r) => r.type === MediaRecordType.FRAME)).toHaveLength(1);

      // Swap in a live GPU VideoFrame stream seamlessly on the same worker & encoder!
      worker.swapSource(env.readable);
      env.enqueueFrame(1600, 1000, 50_000_000);
      await vi.waitFor(() => expect(env.encoders[0]!.encoded.length).toBe(2));
      expect(env.encoders).toHaveLength(1);
      expect(env.uplinkPort.close).not.toHaveBeenCalled();

      // If the track ends unexpectedly, emit non-fatal source-ended and stay alive for stills.
      env.closeReadable();
      await vi.waitFor(() =>
        expect(env.workerEvents).toContainEqual({
          type: "source-ended",
          captureId: 204,
          reason: "track-ended",
        }),
      );
      expect(env.workerEvents.some((e) => (e as { type?: string }).type === "fatal")).toBe(false);
      expect(env.uplinkPort.close).not.toHaveBeenCalled();

      // Stills still encode after track loss!
      await worker.pushStill(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), false);
      await vi.waitFor(() => expect(env.encoders[0]!.encoded.length).toBe(3));
      // Pump stills (forceKey: false) encode as deltas rather than forcing an IDR on every tick.
      expect(env.encoders[0]!.encoded[2]!.keyFrame).toBe(false);
    } finally {
      await worker.stop();
    }
  });

  it("handles silently dropped realtime trailing frames (queueSize === 0) without counting a stall recovery", async () => {
    vi.useFakeTimers();
    const env = setupEnvironment();
    const worker = new StreamEncoderWorker({
      type: "start",
      captureId: 205,
      stream: 15,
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
      await vi.advanceTimersByTimeAsync(0);
      const encoder = env.encoders[0]!;
      encoder.emitChunk({
        type: "key",
        timestamp: 1_000,
        byteLength: 6,
        copyTo(dest) {
          dest.set([0, 0, 0, 1, 0x65, 0x01]);
        },
      });
      env.uplinkPort.onmessage?.({ data: encodeAckRecord(15, 0x1_0001, 1) });

      // Frame 2 is submitted, then hardware silently drops it (encodeQueueSize returns to 0 with no output).
      await vi.advanceTimersByTimeAsync(50);
      env.enqueueFrame(1280, 800, 51_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(encoder.encoded).toHaveLength(2);
      encoder.encodeQueueSize = 0;

      // Past 1200ms watchdog: clears stale metadata and re-encodes retained frame on SAME encoder,
      // emitting ZERO encoder-recovered diagnostics and NEVER pinning software.
      await vi.advanceTimersByTimeAsync(1_600);
      expect(env.encoders).toHaveLength(1);
      expect(encoder.encoded.length).toBeGreaterThanOrEqual(3);
      expect(encoder.encoded[2]!.keyFrame).toBe(true);
      expect(
        env.workerEvents.filter((e) => (e as { type?: string }).type === "diagnostic"),
      ).toEqual([]);
    } finally {
      await worker.stop();
      vi.useRealTimers();
    }
  });

  it("drops a pre-resize frame if updateConfig lands while #ensureEncoder awaits codec probes", async () => {
    const env = setupEnvironment();
    const probe = Promise.withResolvers<{ supported: boolean }>();
    const OrigEncoder = globalThis.VideoEncoder as unknown as {
      isConfigSupported: () => Promise<{ supported: boolean }>;
    };
    OrigEncoder.isConfigSupported = () => probe.promise;
    const worker = new StreamEncoderWorker({
      type: "start",
      captureId: 206,
      stream: 16,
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
      await Promise.resolve();
      await Promise.resolve();

      // Resize lands while VideoEncoder.isConfigSupported is still pending!
      worker.updateConfig(1, {
        viewportWidth: 1440,
        viewportHeight: 900,
        deviceScaleFactor: 1,
        geometryRevision: 2,
      });
      probe.resolve({ supported: true });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      // The pre-resize frame MUST NOT be encoded under the new geometry/epoch!
      expect(env.encoders.flatMap((e) => e.encoded)).toEqual([]);
      expect(env.posted.filter((r) => r.type === MediaRecordType.CONFIG)).toEqual([]);
    } finally {
      await worker.stop();
    }
  });

  it("pauses new submissions until in-flight encodes drain so bitrate cuts never starve under continuous capture", async () => {
    vi.useFakeTimers();
    const env = setupEnvironment();
    const worker = new StreamEncoderWorker({
      type: "start",
      captureId: 207,
      stream: 17,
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
      // Submit two back-to-back frames so 2 encodes are in flight simultaneously.
      env.enqueueFrame(1280, 800, 1_000);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(20);
      env.enqueueFrame(1280, 800, 21_000);
      await vi.advanceTimersByTimeAsync(0);
      const encoder = env.encoders[0]!;
      expect(encoder.encoded).toHaveLength(2);
      expect(encoder.encodeQueueSize).toBe(2);
      const initialBitrate = encoder.configurations[0]!.bitrate!;

      // Severe bitrate cut (4 Mbps -> 1.8 Mbps) arrives while 2 frames are still queued in the encoder.
      env.uplinkPort.onmessage?.({
        data: encodeRateRecord({
          stream: 17,
          maxBitrateBps: 1_800_000,
          maxFps: 60,
          maxLongSide: 0,
        }),
      });

      // Continuous capture delivers frame 3: worker must hold it until frames 1 & 2 drain.
      await vi.advanceTimersByTimeAsync(20);
      env.enqueueFrame(1280, 800, 41_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(encoder.encoded).toHaveLength(2);
      expect(encoder.configurations).toHaveLength(1);

      // Frame 1 finishes: 1 frame still in flight, so frame 3 still waits.
      encoder.emitChunk({
        type: "key",
        timestamp: 1_000,
        byteLength: 2_000,
        copyTo(dest) {
          dest.set([0, 0, 0, 1, 0x65]);
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(encoder.encoded).toHaveLength(2);
      expect(encoder.configurations).toHaveLength(1);

      // Frame 2 finishes: queue is now empty -> live configure() fires cleanly with the cut bitrate, then frame 3 encodes!
      encoder.emitChunk({
        type: "delta",
        timestamp: 21_000,
        byteLength: 1_000,
        copyTo(dest) {
          dest.set([0, 0, 0, 1, 0x41]);
        },
      });
      await vi.advanceTimersByTimeAsync(20);
      expect(encoder.configurations).toHaveLength(2);
      expect(encoder.configurations[1]!.bitrate).toBeLessThan(initialBitrate * 0.75);
      expect(encoder.encoded).toHaveLength(3);
    } finally {
      await worker.stop();
      vi.useRealTimers();
    }
  });

  it("resumes deferred refinement instead of expiring all attempts when credit holds the final frame past 1.2s", async () => {
    vi.useFakeTimers();
    const env = setupEnvironment();
    const worker = new StreamEncoderWorker({
      type: "start",
      captureId: 208,
      stream: 18,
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
      // Frame 1 emits a large unacked chunk that fills the 1 MiB credit budget.
      env.enqueueFrame(1280, 800, 1_000);
      await vi.advanceTimersByTimeAsync(0);
      const encoder = env.encoders[0]!;
      encoder.emitChunk({
        type: "key",
        timestamp: 1_000,
        byteLength: 1_100_000,
        copyTo(dest) {
          dest.set([0, 0, 0, 1, 0x65]);
        },
      });

      // Final source frame arrives while credit is exhausted and stays blocked for 2 full seconds (> 1.2s refine window).
      await vi.advanceTimersByTimeAsync(20);
      env.enqueueFrame(1280, 800, 21_000);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(encoder.encoded).toHaveLength(1);

      // ACK restores credit -> final source frame encodes, then deferred refinement resumes and emits a REFINE delta!
      env.uplinkPort.onmessage?.({ data: encodeAckRecord(18, 0x1_0001, 1) });
      await vi.advanceTimersByTimeAsync(0);
      expect(encoder.encoded).toHaveLength(2);
      encoder.emitChunk({
        type: "delta",
        timestamp: 21_000,
        byteLength: 4_000,
        copyTo(dest) {
          dest.set([0, 0, 0, 1, 0x41]);
        },
      });
      await vi.advanceTimersByTimeAsync(30);
      expect(encoder.encoded).toHaveLength(3);
      encoder.emitChunk({
        type: "delta",
        timestamp: encoder.encoded[2]!.timestamp,
        byteLength: 3_000,
        copyTo(dest) {
          dest.set([0, 0, 0, 1, 0x41]);
        },
      });
      const refined = env.posted.filter(
        (r) => r.type === MediaRecordType.FRAME && (r.header.flags & MediaFrameFlags.REFINE) !== 0,
      );
      expect(refined).toHaveLength(1);
    } finally {
      await worker.stop();
      vi.useRealTimers();
    }
  });

  it.each([true, false])(
    "falls back to a distinct bitrate mode (constant) after async VBR rejection instead of retrying omitted VBR (cached=%s)",
    async (cached) => {
      vi.useFakeTimers();
      const env = setupEnvironment();
      const cachedCodec = {
        codec: "avc1.640033",
        hardwareAcceleration: "prefer-hardware",
        bitrateMode: "variable",
      } as const;
      const worker = new StreamEncoderWorker({
        type: "start",
        captureId: 213,
        stream: 23,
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
        ...(cached ? { cachedCodec } : {}),
        readable: env.readable,
        uplinkPort: env.uplinkPort as unknown as MessagePort,
      });
      try {
        env.enqueueFrame(1280, 800, 1_000);
        await vi.advanceTimersByTimeAsync(0);
        expect(env.encoders[0]!.configurations[0]).toMatchObject(cachedCodec);
        // isConfigSupported advertises VBR, and configure returns before the async error callback.
        env.encoders[0]!.emitError(new Error("VBR initialization failed"));
        await vi.advanceTimersByTimeAsync(0);
        expect(env.encoders).toHaveLength(2);
        const fallback = env.encoders[1]!;
        expect(fallback.configurations[0]?.bitrateMode).toBe("constant");
        expect(fallback.configurations[0]?.hardwareAcceleration).toBe("prefer-hardware");
        expect(fallback.encoded[0]?.keyFrame).toBe(true);
        fallback.emitChunk({
          type: "key",
          timestamp: fallback.encoded[0]!.timestamp,
          byteLength: 6,
          copyTo(dest) {
            dest.set([0, 0, 0, 1, 0x65, 1]);
          },
        });
        expect(env.posted.filter((r) => r.type === MediaRecordType.FRAME)).toHaveLength(1);
        expect(env.workerEvents).not.toContainEqual(expect.objectContaining({ type: "fatal" }));
      } finally {
        await worker.stop();
        vi.useRealTimers();
      }
    },
  );

  it("uses cachedCodec without probing, prefers variable bitrateMode with fallback, and re-probes if configure throws", async () => {
    vi.useFakeTimers();
    const env = setupEnvironment();
    const worker = new StreamEncoderWorker({
      type: "start",
      captureId: 209,
      stream: 19,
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
      cachedCodec: {
        codec: "avc1.4d0033",
        hardwareAcceleration: "prefer-hardware",
        bitrateMode: "variable",
      },
      readable: env.readable,
      uplinkPort: env.uplinkPort as unknown as MessagePort,
    });
    try {
      // Cached codec avoids any VideoEncoder.isConfigSupported probe on first frame.
      env.enqueueFrame(1280, 800, 1_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(env.isConfigSupported).not.toHaveBeenCalled();
      expect(env.encoders).toHaveLength(1);
      expect(env.encoders[0]!.configurations[0]).toMatchObject({
        codec: "avc1.4d0033",
        hardwareAcceleration: "prefer-hardware",
        bitrateMode: "variable",
      });
    } finally {
      await worker.stop();
    }

    // When VBR is unsupported, probe gracefully omits bitrateMode instead of failing.
    const env2 = setupEnvironment();
    env2.isConfigSupported.mockImplementation(async (cfg: VideoEncoderConfig) => ({
      supported: cfg.bitrateMode === undefined,
    }));
    const worker2 = new StreamEncoderWorker({
      type: "start",
      captureId: 210,
      stream: 20,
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
      readable: env2.readable,
      uplinkPort: env2.uplinkPort as unknown as MessagePort,
    });
    try {
      env2.enqueueFrame(1280, 800, 1_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(env2.encoders).toHaveLength(1);
      expect(env2.encoders[0]!.configurations[0]!.bitrateMode).toBeUndefined();
    } finally {
      await worker2.stop();
      vi.useRealTimers();
    }
  });

  it("advances re-encode PTS by real elapsed wall-clock microseconds instead of +1000us", async () => {
    vi.useFakeTimers();
    const env = setupEnvironment();
    const worker = new StreamEncoderWorker({
      type: "start",
      captureId: 211,
      stream: 21,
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
      env.enqueueFrame(1280, 800, 10_000);
      await vi.advanceTimersByTimeAsync(0);
      const encoder = env.encoders[0]!;
      encoder.emitChunk({
        type: "key",
        timestamp: 10_000,
        byteLength: 4_000,
        copyTo(dest) {
          dest.set([0, 0, 0, 1, 0x65]);
        },
      });
      env.uplinkPort.onmessage?.({ data: encodeAckRecord(21, 0x1_0001, 1) });

      // 100ms refine pass re-encodes the same retained frame -> PTS advances by ~100_000us, not +1_000us.
      await vi.advanceTimersByTimeAsync(100);
      expect(encoder.encoded).toHaveLength(2);
      expect(encoder.encoded[1]!.timestamp).toBe(110_000);
      encoder.emitChunk({
        type: "delta",
        timestamp: encoder.encoded[1]!.timestamp,
        byteLength: 500,
        copyTo(dest) {
          dest.set([0, 0, 0, 1, 0x41]);
        },
      });
      env.uplinkPort.onmessage?.({ data: encodeAckRecord(21, 0x1_0001, 2) });

      // KEYREQ 2.5s later -> clamped to MAX_REENCODE_DELTA_US (1_000_000us).
      await vi.advanceTimersByTimeAsync(2_500);
      env.uplinkPort.onmessage?.({ data: encodeKeyReqRecord(21, 0x1_0001) });
      await vi.advanceTimersByTimeAsync(0);
      expect(encoder.encoded).toHaveLength(3);
      expect(encoder.encoded[2]!.timestamp).toBe(1_110_000);
    } finally {
      await worker.stop();
      vi.useRealTimers();
    }
  });

  it("drops pre-resize frames before 150ms deadline, avoids double-epoch bump on resize, and never deadlocks on clamped sizes", async () => {
    vi.useFakeTimers();
    const env = setupEnvironment();
    const worker = new StreamEncoderWorker({
      type: "start",
      captureId: 212,
      stream: 22,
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
      await vi.advanceTimersByTimeAsync(0);
      expect(env.encoders).toHaveLength(1);
      const emitKey = () => {
        const encoder = env.encoders.at(-1)!;
        encoder.emitChunk({
          type: "key",
          timestamp: encoder.encoded.at(-1)!.timestamp,
          byteLength: 6,
          copyTo(dest) {
            dest.set([0, 0, 0, 1, 0x65, 0x01]);
          },
        });
      };
      emitKey();
      const initialConfigs = env.posted.filter((r) => r.type === MediaRecordType.CONFIG);
      expect(initialConfigs).toHaveLength(1);
      const epochBefore =
        initialConfigs[0]!.type === MediaRecordType.CONFIG ? initialConfigs[0]!.body.epoch : 0;

      // Resize viewport: updateConfig bumps localEpoch once (0x1_0001 -> 0x1_0002).
      worker.updateConfig(2, {
        viewportWidth: 900,
        viewportHeight: 600,
        deviceScaleFactor: 1,
        geometryRevision: 2,
      });

      // Stale pre-resize frame at old dimensions (1280x800) within 150ms must be dropped cleanly.
      await vi.advanceTimersByTimeAsync(30);
      env.enqueueFrame(1280, 800, 31_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(env.encoders).toHaveLength(1);

      // Matching post-resize frame (900x600) creates the new encoder WITHOUT a second localEpoch bump!
      await vi.advanceTimersByTimeAsync(20);
      env.enqueueFrame(900, 600, 51_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(env.encoders).toHaveLength(2);
      emitKey();
      const configsAfterResize = env.posted.filter((r) => r.type === MediaRecordType.CONFIG);
      expect(configsAfterResize).toHaveLength(2);
      const resizeEpoch =
        configsAfterResize[1]!.type === MediaRecordType.CONFIG
          ? configsAfterResize[1]!.body.epoch
          : 0;
      expect(resizeEpoch).toBe(epochBefore + 1);

      // Second resize where Viz clamps to unexpected dimensions -> past 150ms deadline, frame is accepted (no deadlock).
      worker.updateConfig(3, {
        viewportWidth: 1400,
        viewportHeight: 900,
        deviceScaleFactor: 1,
        geometryRevision: 3,
      });
      await vi.advanceTimersByTimeAsync(160);
      env.enqueueFrame(1366, 878, 211_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(env.encoders).toHaveLength(3);
    } finally {
      await worker.stop();
      vi.useRealTimers();
    }
  });

  it("syncs Viz capture FPS to plan.fps with 500ms hysteresis and applies live configure at queueSize 1", async () => {
    vi.useFakeTimers();
    const env = setupEnvironment();
    const worker = new StreamEncoderWorker({
      type: "start",
      captureId: 213,
      stream: 23,
      epoch: 1,
      maxLongSide: 2560,
      maxBitrateBps: 8_000_000,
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
    const captureRates = () =>
      env.workerEvents
        .filter(
          (e): e is { type: "capture-rate"; maxFps: number } =>
            (e as { type?: string }).type === "capture-rate",
        )
        .map((e) => e.maxFps);

    try {
      // Frame 1 leaves encodeQueueSize === 1.
      env.enqueueFrame(1280, 800, 1_000);
      await vi.advanceTimersByTimeAsync(0);
      const encoder = env.encoders[0]!;
      expect(encoder.encodeQueueSize).toBe(1);
      expect(encoder.configurations).toHaveLength(1);

      // Constrained link drops plan.fps (e.g. 60 -> 15 or 20) and severely cuts bitrate.
      env.uplinkPort.onmessage?.({
        data: encodeRateRecord({
          stream: 23,
          maxBitrateBps: 800_000,
          maxFps: 60,
          maxLongSide: 0,
        }),
      });

      // Next frame while encodeQueueSize === 1 applies live configure immediately (no full-drain bubble!).
      await vi.advanceTimersByTimeAsync(120);
      env.enqueueFrame(1280, 800, 121_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(encoder.configurations).toHaveLength(2);
      expect(encoder.configurations[1]!.bitrate).toBe(800_000);
      const lowFps = encoder.configurations[1]!.framerate!;
      expect(lowFps).toBeLessThan(60);

      // First plan.fps drop applies immediately, and a rapid follow-up recovery within 500ms waits for hysteresis!
      expect(captureRates()).toEqual([lowFps]);
      env.uplinkPort.onmessage?.({
        data: encodeRateRecord({
          stream: 23,
          maxBitrateBps: 8_000_000,
          maxFps: 60,
          maxLongSide: 0,
        }),
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(captureRates()).toEqual([lowFps]);
      await vi.advanceTimersByTimeAsync(350);
      expect(captureRates()).toEqual([lowFps, 60]);
    } finally {
      await worker.stop();
      vi.useRealTimers();
    }
  });

  it("avoids per-frame refine timer churn and reuses one OffscreenCanvas across poster epochs", async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const env = setupEnvironment();
    const worker = new StreamEncoderWorker({
      type: "start",
      captureId: 214,
      stream: 24,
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
      await vi.advanceTimersByTimeAsync(0);
      const encoder = env.encoders[0]!;
      encoder.emitChunk({
        type: "key",
        timestamp: 1_000,
        byteLength: 4_000,
        copyTo(dest) {
          dest.set([0, 0, 0, 1, 0x65]);
        },
      });
      env.uplinkPort.onmessage?.({ data: encodeAckRecord(24, 0x1_0001, 1) });

      // Stream 10 frames at ~60Hz (every 17ms) while refine timer is already armed (100ms).
      // Because a single armed timer checks #lastActivityMs, 60Hz frames must NOT re-arm refine setTimeout on every frame.
      const timersBeforeBurst = setTimeoutSpy.mock.calls.length;
      for (let i = 1; i <= 5; i += 1) {
        await vi.advanceTimersByTimeAsync(17);
        const ts = 1_000 + i * 17_000;
        env.enqueueFrame(1280, 800, ts);
        await vi.advanceTimersByTimeAsync(0);
        encoder.emitChunk({
          type: "delta",
          timestamp: ts,
          byteLength: 1_000,
          copyTo(dest) {
            dest.set([0, 0, 0, 1, 0x41]);
          },
        });
        env.uplinkPort.onmessage?.({ data: encodeAckRecord(24, 0x1_0001, i + 1) });
      }
      const refineTimersDuringBurst = setTimeoutSpy.mock.calls
        .slice(timersBeforeBurst)
        .filter(([, delay]) => delay === 100);
      expect(refineTimersDuringBurst).toHaveLength(0);

      // Let quiescence refine converge -> jumps straight to poster timer and allocates 1 OffscreenCanvas.
      await vi.advanceTimersByTimeAsync(150);
      const refineFrame = encoder.encoded.at(-1)!;
      encoder.emitChunk({
        type: "delta",
        timestamp: refineFrame.timestamp,
        byteLength: 200,
        copyTo(dest) {
          dest.set([0, 0, 0, 1, 0x41]);
        },
      });
      env.uplinkPort.onmessage?.({ data: encodeAckRecord(24, 0x1_0001, 7) });
      await vi.advanceTimersByTimeAsync(1_300);
      expect(env.canvases).toHaveLength(1);

      // Resize into a new epoch and let a second poster fire -> reuses the EXACT same OffscreenCanvas!
      worker.updateConfig(2, {
        viewportWidth: 960,
        viewportHeight: 600,
        deviceScaleFactor: 1,
        geometryRevision: 2,
      });
      env.enqueueFrame(960, 600, 2_000_000);
      await vi.advanceTimersByTimeAsync(0);
      const encoder2 = env.encoders[1]!;
      encoder2.emitChunk({
        type: "key",
        timestamp: 2_000_000,
        byteLength: 3_000,
        copyTo(dest) {
          dest.set([0, 0, 0, 1, 0x65]);
        },
      });
      env.uplinkPort.onmessage?.({ data: encodeAckRecord(24, 0x1_0002, 1) });
      await vi.advanceTimersByTimeAsync(100);
      const refineFrame2 = encoder2.encoded.at(-1)!;
      encoder2.emitChunk({
        type: "delta",
        timestamp: refineFrame2.timestamp,
        byteLength: 200,
        copyTo(dest) {
          dest.set([0, 0, 0, 1, 0x41]);
        },
      });
      await vi.advanceTimersByTimeAsync(1_300);
      expect(env.canvases).toHaveLength(1);
    } finally {
      setTimeoutSpy.mockRestore();
      await worker.stop();
      vi.useRealTimers();
    }
  });

  it("rejects an unproven codec that silently drains encodeQueueSize to 0 without emitting a first frame", async () => {
    vi.useFakeTimers();
    const env = setupEnvironment();
    const worker = new StreamEncoderWorker({
      type: "start",
      captureId: 215,
      stream: 25,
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
      await vi.advanceTimersByTimeAsync(0);
      expect(env.encoders).toHaveLength(1);
      const firstEncoder = env.encoders[0]!;
      const firstTuple = {
        codec: firstEncoder.configurations[0]!.codec,
        hardwareAcceleration: firstEncoder.configurations[0]!.hardwareAcceleration,
        bitrateMode: firstEncoder.configurations[0]!.bitrateMode,
      };

      // Simulate an unproven encoder that silently drops the frame and drains encodeQueueSize to 0
      // without invoking output() or error().
      firstEncoder.encodeQueueSize = 0;

      await vi.advanceTimersByTimeAsync(3_600);
      expect(env.encoders.length).toBeGreaterThanOrEqual(2);
      expect(
        env.workerEvents.some(
          (event) =>
            (event as { type?: string; kind?: string; reason?: string }).type === "diagnostic" &&
            (event as { kind?: string }).kind === "encoder-recovered" &&
            (event as { reason?: string }).reason === "encoder-queue-stalled",
        ),
      ).toBe(true);

      const secondEncoder = env.encoders[1]!;
      expect({
        codec: secondEncoder.configurations[0]!.codec,
        hardwareAcceleration: secondEncoder.configurations[0]!.hardwareAcceleration,
        bitrateMode: secondEncoder.configurations[0]!.bitrateMode,
      }).not.toEqual(firstTuple);

      secondEncoder.emitChunk({
        type: "key",
        timestamp: secondEncoder.encoded[0]!.timestamp,
        byteLength: 4_000,
        copyTo(dest) {
          dest.set([0, 0, 0, 1, 0x65]);
        },
      });
      expect(env.posted.some((record) => record.type === MediaRecordType.FRAME)).toBe(true);
    } finally {
      await worker.stop();
      vi.useRealTimers();
    }
  });

  it("holds encoder dimensions steady across transient Chromium HiDPI AutoScaler scale oscillations", async () => {
    vi.useFakeTimers();
    const env = setupEnvironment();
    const worker = new StreamEncoderWorker({
      type: "start",
      captureId: 216,
      stream: 26,
      epoch: 1,
      maxLongSide: 2560,
      maxBitrateBps: 18_000_000,
      maxFps: 60,
      config: {
        viewportWidth: 669,
        viewportHeight: 845,
        deviceScaleFactor: 2,
        geometryRevision: 1,
      },
      cachedCodec: {
        codec: "avc1.640033",
        hardwareAcceleration: "prefer-hardware",
        bitrateMode: "variable",
      },
      readable: env.readable,
      uplinkPort: env.uplinkPort as unknown as MessagePort,
    });
    try {
      const drainEncoder = () => {
        const enc = env.encoders.at(-1);
        if (!enc) return;
        while (enc.encodeQueueSize > 0) {
          const submitted = enc.encoded[enc.encoded.length - enc.encodeQueueSize]!;
          enc.emitChunk({
            type: submitted.keyFrame ? "key" : "delta",
            timestamp: submitted.timestamp,
            byteLength: submitted.keyFrame ? 20_000 : 1_500,
            copyTo(dest) {
              dest.set([0, 0, 0, 1, submitted.keyFrame ? 0x65 : 0x41]);
            },
          });
          const frameRec = env.posted.at(-1);
          if (frameRec?.type === MediaRecordType.FRAME) {
            env.uplinkPort.onmessage?.({
              data: encodeAckRecord(
                frameRec.header.stream,
                frameRec.header.epoch,
                frameRec.header.sequence,
              ),
            });
          }
        }
      };

      // Exact observed oscillation runs from a real 669x845 iPhone Duo capture session
      // (2007x2535 <-> 1338x1690 dips plus a 2258x2852 blip).
      const runs: ReadonlyArray<readonly [number, number, number]> = [
        [2007, 2535, 30],
        [1338, 1690, 2],
        [2007, 2535, 30],
        [1338, 1690, 4],
        [2007, 2535, 29],
        [2258, 2852, 3],
        [2007, 2535, 40],
        [1338, 1690, 9],
        [2007, 2535, 20],
      ];
      let nowUs = 20_000;
      let totalFrames = 0;
      for (const [w, h, count] of runs) {
        for (let i = 0; i < count; i++) {
          totalFrames += 1;
          await vi.advanceTimersByTimeAsync(20);
          nowUs += 20_000;
          env.enqueueFrame(w, h, nowUs);
          await vi.advanceTimersByTimeAsync(0);
          drainEncoder();
        }
      }

      // Zero encoder restarts, 1 CONFIG, 1 keyframe across the entire oscillation run.
      expect(env.encoders).toHaveLength(1);
      expect(env.posted.filter((r) => r.type === MediaRecordType.CONFIG)).toHaveLength(1);
      const frames = env.posted.filter((r) => r.type === MediaRecordType.FRAME);
      expect(frames).toHaveLength(totalFrames);
      expect(frames.filter((r) => (r.header.flags & MediaFrameFlags.KEY) !== 0)).toHaveLength(1);

      // A single dipped retained frame going idle for > 2 s (driving REFINE + KEYREQ re-encodes)
      // must NEVER falsely trip the sustained source-scale threshold.
      await vi.advanceTimersByTimeAsync(20);
      nowUs += 20_000;
      env.enqueueFrame(1338, 1690, nowUs);
      await vi.advanceTimersByTimeAsync(0);
      drainEncoder();
      for (const delay of [150, 200, 400, 700, 600]) {
        await vi.advanceTimersByTimeAsync(delay);
        drainEncoder();
      }
      env.uplinkPort.onmessage?.({ data: encodeKeyReqRecord(26, (1 << 16) | 1) });
      await vi.advanceTimersByTimeAsync(0);
      drainEncoder();
      expect(env.encoders).toHaveLength(1);

      // Return to 2007x2535 before verifying that a genuinely sustained scale change settles once.
      await vi.advanceTimersByTimeAsync(20);
      nowUs += 2_070_000;
      env.enqueueFrame(2007, 2535, nowUs);
      await vi.advanceTimersByTimeAsync(0);
      drainEncoder();

      // A genuinely sustained source scale change (> 1500 ms across >= 2 fresh frames) settles once.
      for (let i = 0; i < 4; i++) {
        for (let step = 0; step < 6; step++) {
          await vi.advanceTimersByTimeAsync(100);
          drainEncoder();
        }
        nowUs += 600_000;
        env.enqueueFrame(1338, 1690, nowUs);
        await vi.advanceTimersByTimeAsync(0);
        drainEncoder();
      }
      expect(env.encoders).toHaveLength(2);
      expect(env.encoders[1]!.configurations[0]).toMatchObject({ width: 1338, height: 1690 });
    } finally {
      await worker.stop();
      vi.useRealTimers();
    }
  });

  it("accepts HiDPI AutoScaler post-resize frames immediately without waiting for the 150ms deadline", async () => {
    vi.useFakeTimers();
    const env = setupEnvironment();
    const worker = new StreamEncoderWorker({
      type: "start",
      captureId: 217,
      stream: 27,
      epoch: 1,
      maxLongSide: 2560,
      maxBitrateBps: 18_000_000,
      maxFps: 60,
      config: {
        viewportWidth: 1280,
        viewportHeight: 800,
        deviceScaleFactor: 2,
        geometryRevision: 1,
      },
      readable: env.readable,
      uplinkPort: env.uplinkPort as unknown as MessagePort,
    });
    try {
      env.enqueueFrame(2560, 1600, 1_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(env.encoders).toHaveLength(1);

      // Resize to 669x845@2x (expected 1338x1690). Chromium HiDPI AutoScaler delivers 2007x2535 (1.5x).
      worker.updateConfig(2, {
        viewportWidth: 669,
        viewportHeight: 845,
        deviceScaleFactor: 2,
        geometryRevision: 2,
      });

      // Stale pre-resize frame at 2560x1600 must still be dropped before 150ms.
      await vi.advanceTimersByTimeAsync(16);
      env.enqueueFrame(2560, 1600, 17_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(env.encoders).toHaveLength(1);

      // HiDPI-scaled post-resize frame (2007x2535) must be accepted immediately at t=32ms.
      await vi.advanceTimersByTimeAsync(16);
      env.enqueueFrame(2007, 2535, 33_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(env.encoders).toHaveLength(2);
      expect(env.encoders[1]!.configurations[0]).toMatchObject({ width: 2006, height: 2534 });
    } finally {
      await worker.stop();
      vi.useRealTimers();
    }
  });
});
