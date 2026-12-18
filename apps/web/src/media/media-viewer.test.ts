import { readFileSync } from "node:fs";
import path from "node:path";
import {
  MediaCodec,
  MediaFrameFlags,
  MediaPosterMime,
  MediaRecordType,
  decodeMediaRecord,
  encodeControlRecord,
  encodeFrameRecord,
  encodePosterRecord,
  normalizeH264ZeroReorder,
  type MediaConfigBody,
  type MediaFrameHeader,
  type MediaRecord,
  type MediaSubscribeTarget,
} from "@opensteer/media";
import { BrowserSurfaceIdSchema } from "@opensteer/core";
import type { HostClient } from "@opensteer/client/host";
import {
  MediaLinkClient,
  type BinaryMediaTransportCallbacks,
  type MediaSubscriptionCallbacks,
  type MediaSubscriptionHandle,
} from "@opensteer/client/media";
import { afterEach, describe, expect, it, vi } from "vitest";
import { viewerPictureStatus } from "../components/browser/browser-picture.js";
import { drawnMediaPicture, mediaSnapshotToFrameView } from "./browser-frame-layout.js";
import { WebMediaViewerClient } from "./media-viewer-client.js";
import {
  acquireWebMediaViewer,
  disposeWebMediaViewer,
  preconnectPage,
  subscribeWebMediaViewer,
} from "./media-viewer-registry.js";
import { StreamCanvasDecoder, type ViewerSurfaceSnapshot } from "./media-viewer.worker.js";

function makeFakeCanvas() {
  const drawImage = vi.fn();
  const clearRect = vi.fn();
  const fillRect = vi.fn();
  const save = vi.fn();
  const restore = vi.fn();
  const beginPath = vi.fn();
  const roundRect = vi.fn();
  const clip = vi.fn();
  const isContextLost = vi.fn(() => false);
  const ctx = {
    drawImage,
    clearRect,
    fillRect,
    save,
    restore,
    beginPath,
    roundRect,
    clip,
    isContextLost,
    fillStyle: "",
    imageSmoothingEnabled: true,
    imageSmoothingQuality: "low",
  };
  const canvas = Object.assign(new EventTarget(), {
    width: 0,
    height: 0,
    getContext: vi.fn(() => ctx),
  });
  return {
    canvas: canvas as unknown as OffscreenCanvas,
    ctx,
    drawImage,
    clearRect,
    fillRect,
    save,
    restore,
    clip,
    isContextLost,
  };
}

/** A stand-in subscription: records what the decoder tells the link. */
function makeFakeLink() {
  const acknowledged: Array<{ epoch: number; sequence: number }> = [];
  const decoded: Array<{ epoch: number; sequence: number }> = [];
  let keyRequests = 0;
  let callbacks: MediaSubscriptionCallbacks | null = null;
  const handle: MediaSubscriptionHandle = {
    requestId: "sub_1",
    stream: 1,
    acknowledged: (header) => acknowledged.push({ epoch: header.epoch, sequence: header.sequence }),
    decoded: (header) => decoded.push({ epoch: header.epoch, sequence: header.sequence }),
    requestKeyframe: () => {
      keyRequests += 1;
    },
    setViewLongSide: () => undefined,
    unsubscribe: () => undefined,
  };
  return {
    subscribe: (next: MediaSubscriptionCallbacks) => {
      callbacks = next;
      return handle;
    },
    get callbacks() {
      return callbacks!;
    },
    acknowledged,
    decoded,
    keyRequests: () => keyRequests,
  };
}

/** Stubs WebCodecs; returns every VideoDecoder created and a rAF queue to run by hand. */
function stubWebCodecs(outputAfterChunks?: number) {
  const rafQueue: Array<() => void> = [];
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    rafQueue.push(cb);
    return rafQueue.length;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  const decoders: FakeVideoDecoder[] = [];
  class FakeEncodedVideoChunk {
    readonly type: string;
    readonly timestamp: number;
    readonly data: Uint8Array;
    constructor(init: { type: string; timestamp: number; data?: BufferSource }) {
      this.type = init.type;
      this.timestamp = init.timestamp;
      this.data =
        init.data instanceof Uint8Array
          ? init.data
          : init.data instanceof ArrayBuffer
            ? new Uint8Array(init.data)
            : init.data && ArrayBuffer.isView(init.data)
              ? new Uint8Array(init.data.buffer, init.data.byteOffset, init.data.byteLength)
              : new Uint8Array();
    }
  }
  class FakeVideoDecoder {
    state = "unconfigured";
    decodeQueueSize = 0;
    throwOnDecode = false;
    #keyRequired = true;
    #onDequeue: (() => void) | undefined;
    readonly #heldTimestamps: number[] = [];
    readonly decoded: Array<{ type: string; timestamp: number; data: Uint8Array }> = [];
    readonly output: (frame: unknown) => void;
    readonly error: (err: unknown) => void;
    readonly flush = vi.fn(async () => {
      this.#keyRequired = true;
      await Promise.resolve();
      this.dequeue(this.decodeQueueSize);
      for (const timestamp of this.#heldTimestamps.splice(0)) this.output(videoFrame(timestamp));
    });
    constructor(init: { output: (frame: unknown) => void; error: (err: unknown) => void }) {
      this.output = init.output;
      this.error = init.error;
      decoders.push(this);
    }
    config?: VideoDecoderConfig;
    configure(config: VideoDecoderConfig) {
      this.config = config;
      this.state = "configured";
    }
    addEventListener(_type: "dequeue", listener: () => void) {
      this.#onDequeue = listener;
    }
    dequeue(count: number, notify = true) {
      this.decodeQueueSize -= count;
      if (notify) this.#onDequeue?.();
    }
    decode(chunk: FakeEncodedVideoChunk) {
      if (this.throwOnDecode) throw new Error("bad chunk");
      if (this.#keyRequired && chunk.type !== "key")
        throw new DOMException("key needed", "DataError");
      this.#keyRequired = false;
      this.decodeQueueSize += 1;
      this.decoded.push({ type: chunk.type, timestamp: chunk.timestamp, data: chunk.data });
      if (outputAfterChunks !== undefined) {
        this.#heldTimestamps.push(chunk.timestamp);
        if (this.#heldTimestamps.length >= outputAfterChunks) {
          this.output(videoFrame(this.#heldTimestamps.shift()!));
        }
      }
    }
    close() {
      this.state = "closed";
    }
  }
  vi.stubGlobal("EncodedVideoChunk", FakeEncodedVideoChunk);
  vi.stubGlobal("VideoDecoder", FakeVideoDecoder);
  const videoFrame = (timestamp: number) => ({
    timestamp,
    displayWidth: 2560,
    displayHeight: 1600,
    codedWidth: 2560,
    codedHeight: 1600,
    close: vi.fn(),
  });
  return { rafQueue, decoders, videoFrame };
}

function stubImageBitmaps() {
  const closed: number[] = [];
  let next = 1;
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => {
      const id = next++;
      return { width: 640, height: 400, close: () => closed.push(id) };
    }),
  );
  return closed;
}

function h264Header(seq: number, key: boolean, epoch = 1): MediaFrameHeader {
  return {
    stream: 1,
    epoch,
    sequence: seq,
    keySequence: key ? seq : 1,
    codec: MediaCodec.H264_ANNEX_B,
    flags: key ? MediaFrameFlags.KEY : MediaFrameFlags.NONE,
    width: 1280,
    height: 800,
    payloadLength: 5,
    ptsMicros: seq * 16_666,
  };
}

const sampleConfig: MediaConfigBody = {
  epoch: 3,
  codec: MediaCodec.H264_ANNEX_B,
  viewportWidth: 1280,
  viewportHeight: 800,
  captureWidth: 2560,
  captureHeight: 1600,
  deviceScaleFactor: 2,
  geometryRevision: 7,
  crop: { x: 0, y: 0, width: 1280, height: 800 },
};

const posterHeader = {
  stream: 1,
  epoch: 1,
  width: 640,
  height: 400,
  mime: MediaPosterMime.JPEG,
  payloadLength: 4,
};
const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("StreamCanvasDecoder (off-main-thread Web/Desktop Viewer Worker)", () => {
  it("returns credit in dequeue order and paints only the newest picture per animation frame", () => {
    const { rafQueue, decoders, videoFrame } = stubWebCodecs();
    const { canvas, drawImage } = makeFakeCanvas();
    const link = makeFakeLink();
    const snapshots: ViewerSurfaceSnapshot[] = [];
    const decoder = new StreamCanvasDecoder(
      "s1",
      canvas,
      (snap) => snapshots.push(snap),
      link.subscribe,
      1280,
    );
    link.callbacks.onConfig!({ ...sampleConfig, epoch: 1 });

    // Without a reference picture a delta is dropped, releases credit and asks for a keyframe.
    decoder.onFrame(h264Header(0, false), new Uint8Array([0, 0, 0, 1, 0x41]));
    expect(link.keyRequests()).toBe(1);
    expect(link.acknowledged.map((d) => d.sequence)).toEqual([0]);
    expect(decoders).toHaveLength(0);

    decoder.onFrame(h264Header(1, true), new Uint8Array([0, 0, 0, 1, 0x65]));
    decoder.onFrame(h264Header(2, false), new Uint8Array([0, 0, 0, 1, 0x41]));
    decoder.onFrame(h264Header(3, false), new Uint8Array([0, 0, 0, 1, 0x41]));
    expect(decoders[0]!.decoded.map((c) => c.type)).toEqual(["key", "delta", "delta"]);
    expect(link.acknowledged.map((d) => d.sequence)).toEqual([0]);
    decoders[0]!.dequeue(2);
    expect(link.acknowledged.map((d) => d.sequence)).toEqual([0, 2]);
    expect(link.decoded).toEqual([]);
    expect(rafQueue).toEqual([]);

    const f1 = videoFrame(1);
    const f2 = videoFrame(2);
    const f3 = videoFrame(3);
    decoders[0]!.output(f1);
    expect(link.decoded).toEqual([{ epoch: 1, sequence: 1 }]);
    decoders[0]!.output(f2);
    // The last picture arrives before the dequeue event.
    decoders[0]!.dequeue(1, false);
    decoders[0]!.output(f3);
    expect(link.acknowledged.map((d) => d.sequence)).toEqual([0, 2, 3]);
    expect(link.decoded.map((d) => d.sequence)).toEqual([1]);
    expect(f1.close).toHaveBeenCalledOnce();
    expect(f2.close).toHaveBeenCalledOnce();
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(f1, 0, 0, 2560, 1600);
    expect(rafQueue).toHaveLength(1);

    rafQueue[0]!();
    expect(link.decoded.map((d) => d.sequence)).toEqual([1, 3]);
    expect(drawImage).toHaveBeenLastCalledWith(f3, 0, 0, 2560, 1600);
    expect(f3.close).toHaveBeenCalledOnce();
    expect(snapshots.at(-1)).toMatchObject({
      picture: "frame",
      displayedEpoch: 1,
      displayedGeometryRevision: 7,
    });
    decoder.dispose();
  });

  it.each(["async error", "synchronous throw"])(
    "releases dropped credit on %s and recovers from the next keyframe",
    (failure) => {
      const { decoders, videoFrame } = stubWebCodecs();
      const { canvas } = makeFakeCanvas();
      const link = makeFakeLink();
      const decoder = new StreamCanvasDecoder("s3", canvas, () => undefined, link.subscribe, 1280);

      decoder.onFrame(h264Header(1, true), new Uint8Array([0, 0, 0, 1, 0x65]));
      decoders[0]!.throwOnDecode = failure === "synchronous throw";
      decoder.onFrame(h264Header(2, false), new Uint8Array([0, 0, 0, 1, 0x41]));
      if (failure === "async error") decoders[0]!.error(new Error("decode-boom"));
      expect(link.keyRequests()).toBe(1);
      expect(decoders[0]!.state).toBe("closed");
      // Output of the dead decoder acknowledges nothing.
      decoders[0]!.output(videoFrame(2));
      expect(link.decoded).toEqual([]);
      expect(link.acknowledged.map((d) => d.sequence)).toEqual([2]);

      decoder.onFrame(h264Header(3, false), new Uint8Array([0, 0, 0, 1, 0x41]));
      expect(decoders).toHaveLength(1);
      expect(link.acknowledged.map((d) => d.sequence)).toEqual([2, 3]);
      decoder.onFrame(h264Header(4, true), new Uint8Array([0, 0, 0, 1, 0x65]));
      expect(decoders).toHaveLength(2);
      decoders[0]!.error(new Error("late error"));
      expect(decoders[1]!.state).toBe("configured");
      decoders[1]!.dequeue(1, false);
      decoders[1]!.output(videoFrame(decoders[1]!.decoded.at(-1)!.timestamp));
      expect(link.decoded).toEqual([{ epoch: 1, sequence: 4 }]);
      decoder.dispose();
    },
  );

  it("returns credit when a JPEG decode fails and keeps waiting for a picture", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn().mockRejectedValue(new Error("bad JPEG")));
    const { canvas, drawImage } = makeFakeCanvas();
    const link = makeFakeLink();
    const decoder = new StreamCanvasDecoder("s", canvas, () => undefined, link.subscribe, 1280);
    decoder.onFrame({ ...h264Header(1, true), codec: MediaCodec.JPEG }, jpegBytes);
    await vi.waitFor(() => expect(link.acknowledged).toEqual([{ epoch: 1, sequence: 1 }]));
    expect(link.decoded).toEqual([]);
    expect(link.keyRequests()).toBe(1);
    expect(drawImage).not.toHaveBeenCalled();
    decoder.dispose();
  });

  it("bounds JPEG decoding to 1 active decode plus 1 newest pending slot and coalesces paints on rAF", async () => {
    const first = Promise.withResolvers<ImageBitmap>();
    const second = Promise.withResolvers<ImageBitmap>();
    const createBitmap = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    vi.stubGlobal("createImageBitmap", createBitmap);
    const rafQueue: Array<() => void> = [];
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const { canvas, drawImage } = makeFakeCanvas();
    const link = makeFakeLink();
    const decoder = new StreamCanvasDecoder("s", canvas, () => undefined, link.subscribe, 1280);
    const receive = (sequence: number, epoch: number) =>
      decoder.onFrame({ ...h264Header(sequence, true, epoch), codec: MediaCodec.JPEG }, jpegBytes);
    const firstBitmap = { width: 1280, height: 800, close: vi.fn() };
    const secondBitmap = { width: 1280, height: 800, close: vi.fn() };

    receive(10, 1);
    receive(11, 1);
    receive(1, 2);
    // Only 1 createImageBitmap is in flight; intermediate (1, 11) was dropped and acknowledged.
    expect(createBitmap).toHaveBeenCalledTimes(1);
    expect(link.acknowledged).toEqual([{ epoch: 1, sequence: 11 }]);

    first.resolve(firstBitmap as unknown as ImageBitmap);
    await first.promise;
    await Promise.resolve();
    // First JPEG paints immediately while the newest one starts decoding.
    expect(createBitmap).toHaveBeenCalledTimes(2);
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(firstBitmap, 0, 0, 1280, 800);
    expect(rafQueue).toHaveLength(0);

    // Sustained playback coalesces the next JPEG until rAF.
    second.resolve(secondBitmap as unknown as ImageBitmap);
    await second.promise;
    await Promise.resolve();
    expect(firstBitmap.close).toHaveBeenCalledOnce();
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(rafQueue).toHaveLength(1);

    rafQueue[0]!();
    expect(drawImage).toHaveBeenLastCalledWith(secondBitmap, 0, 0, 1280, 800);
    expect(secondBitmap.close).toHaveBeenCalledOnce();
    expect(link.decoded).toEqual([
      { epoch: 1, sequence: 10 },
      { epoch: 2, sequence: 1 },
    ]);
    decoder.dispose();
  });

  it("keeps a deferred JPEG keyframe retry when an older JPEG finishes painting, and cancels when a newer one does", async () => {
    vi.useFakeTimers();
    try {
      const decodes = Array.from({ length: 5 }, () => Promise.withResolvers<ImageBitmap>());
      let next = 0;
      vi.stubGlobal(
        "createImageBitmap",
        vi.fn(() => decodes[next++]!.promise),
      );
      const { canvas, drawImage } = makeFakeCanvas();
      const link = makeFakeLink();
      const decoder = new StreamCanvasDecoder("s", canvas, () => undefined, link.subscribe, 1280);
      const receive = (sequence: number) =>
        decoder.onFrame({ ...h264Header(sequence, true), codec: MediaCodec.JPEG }, jpegBytes);

      // JPEG 1 fails immediately -> consumes KEYREQ #1 and opens the 1 s throttle window.
      receive(1);
      decodes[0]!.reject(new Error("corrupt-1"));
      await Promise.resolve();
      await Promise.resolve();
      expect(link.keyRequests()).toBe(1);

      // JPEG 4 fails inside the throttle window -> schedules deferred retry; older JPEG 3 then paints.
      receive(4);
      decodes[1]!.reject(new Error("corrupt-4"));
      await Promise.resolve();
      await Promise.resolve();
      expect(link.keyRequests()).toBe(1);

      receive(3);
      const bitmap3 = { width: 1280, height: 800, close: vi.fn() };
      decodes[2]!.resolve(bitmap3 as unknown as ImageBitmap);
      await decodes[2]!.promise;
      await Promise.resolve();
      expect(drawImage).toHaveBeenCalledTimes(1);

      // Older JPEG 3 must not cancel JPEG 4's deferred retry.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(link.keyRequests()).toBe(2);

      // JPEG 5 fails inside the new throttle window, then newer JPEG 6 paints and cancels the retry.
      receive(5);
      decodes[3]!.reject(new Error("corrupt-5"));
      await Promise.resolve();
      await Promise.resolve();
      expect(link.keyRequests()).toBe(2);

      receive(6);
      const bitmap6 = { width: 1280, height: 800, close: vi.fn() };
      decodes[4]!.resolve(bitmap6 as unknown as ImageBitmap);
      await decodes[4]!.promise;
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1_100);
      expect(link.keyRequests()).toBe(2);
      expect(drawImage).toHaveBeenCalledTimes(2);
      decoder.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases credit for active and queued JPEGs when the picture is withheld", async () => {
    const bitmapDecode = Promise.withResolvers<ImageBitmap>();
    const createBitmap = vi.fn().mockReturnValue(bitmapDecode.promise);
    vi.stubGlobal("createImageBitmap", createBitmap);
    const { canvas, drawImage } = makeFakeCanvas();
    const link = makeFakeLink();
    const decoder = new StreamCanvasDecoder("s", canvas, () => undefined, link.subscribe, 1280);
    for (const sequence of [1, 2]) {
      decoder.onFrame({ ...h264Header(sequence, true), codec: MediaCodec.JPEG }, jpegBytes);
    }
    expect(createBitmap).toHaveBeenCalledTimes(1);
    link.callbacks.onState!({ phase: "protected", stale: true, reason: "minimized" });
    expect(link.acknowledged.map((header) => header.sequence)).toEqual([2]);

    const bitmap = { width: 1280, height: 800, close: vi.fn() };
    bitmapDecode.resolve(bitmap as unknown as ImageBitmap);
    await bitmapDecode.promise;
    expect(bitmap.close).toHaveBeenCalledTimes(1);
    expect(drawImage).not.toHaveBeenCalled();
    expect(link.acknowledged).toHaveLength(1);
    decoder.dispose();
  });

  it("closes poster ImageBitmap in finally even if drawing throws", async () => {
    const bitmap = { width: 1280, height: 800, close: vi.fn() };
    vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue(bitmap));
    const { canvas, drawImage } = makeFakeCanvas();
    drawImage.mockImplementationOnce(() => {
      throw new Error("draw failed");
    });
    const link = makeFakeLink();
    const decoder = new StreamCanvasDecoder(
      "s-poster",
      canvas,
      () => undefined,
      link.subscribe,
      1280,
    );
    decoder.onPoster(posterHeader, jpegBytes);
    await vi.waitFor(() => expect(bitmap.close).toHaveBeenCalledOnce());
    decoder.dispose();
  });

  it("draws posters until a frame decodes and never over a decoded frame", async () => {
    const closedBitmaps = stubImageBitmaps();
    const { canvas, drawImage } = makeFakeCanvas();
    const link = makeFakeLink();
    const snapshots: ViewerSurfaceSnapshot[] = [];
    const decoder = new StreamCanvasDecoder(
      "s2",
      canvas,
      (snap) => snapshots.push(snap),
      link.subscribe,
      1280,
    );
    link.callbacks.onConfig!({ ...sampleConfig, codec: MediaCodec.JPEG });

    decoder.onPoster(posterHeader, jpegBytes);
    await vi.waitFor(() => expect(snapshots.at(-1)?.picture).toBe("poster"));
    expect(drawImage).toHaveBeenCalledTimes(1);

    decoder.onFrame(
      { ...h264Header(1, true), codec: MediaCodec.JPEG, payloadLength: 4 },
      jpegBytes,
    );
    await vi.waitFor(() => expect(link.decoded).toEqual([{ epoch: 1, sequence: 1 }]));
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(snapshots.at(-1)?.picture).toBe("frame");

    decoder.onPoster(posterHeader, jpegBytes);
    await Promise.resolve();
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(closedBitmaps).toEqual([1, 2]);
    decoder.dispose();
  });

  it("maps a snapshot to the geometry pointer input aims at, only once a frame is shown", () => {
    const surfaceId = BrowserSurfaceIdSchema.parse("srf_00000000-0000-4000-8000-000000000001");
    const base = {
      key: "s1",
      phase: "live",
      stale: false,
      config: sampleConfig,
      displayedEpoch: 2,
      displayedGeometryRevision: 7,
    } as const;
    expect(mediaSnapshotToFrameView(surfaceId, { ...base, picture: "poster" })).toBeNull();
    expect(mediaSnapshotToFrameView(surfaceId, { ...base, picture: "frame" })?.header).toEqual({
      geometryRevision: 7,
      rasterWidth: 2560,
      rasterHeight: 1600,
      surfaceId,
      viewportWidth: 1280,
      viewportHeight: 800,
      capture: { width: 1280, height: 800, revision: 3 },
    });
  });
});

/** A real `MediaLinkClient` over an in-memory socket, feeding one decoder as the worker does. */
function workerSurface(
  stubs: ReturnType<typeof stubWebCodecs>,
  target: MediaSubscribeTarget = { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_1" },
) {
  const sent: MediaRecord[] = [];
  let transport: BinaryMediaTransportCallbacks | null = null;
  const client = new MediaLinkClient(
    (cb) => {
      transport = cb;
      return {
        readyState: "open",
        send: (record) => sent.push(decodeMediaRecord(record)),
        close: () => undefined,
      };
    },
    { maxLongSide: 4096 },
  );
  const snapshots: ViewerSurfaceSnapshot[] = [];
  const { canvas, clearRect, drawImage } = makeFakeCanvas();
  const decoder = new StreamCanvasDecoder(
    "surface",
    canvas,
    (snap) => snapshots.push(snap),
    (callbacks, viewLongSide) =>
      client.subscribe({
        target,
        mode: "control",
        viewLongSide,
        callbacks,
      }),
    1280,
    false,
  );
  const deliver = (raw: Uint8Array) => transport!.onMessage(raw);
  const requestId = () => {
    const subscribe = sent.filter((r) => r.type === MediaRecordType.SUBSCRIBE).at(-1);
    return subscribe?.type === MediaRecordType.SUBSCRIBE ? subscribe.body.requestId : "";
  };
  const record = {
    open: () =>
      encodeControlRecord({
        type: MediaRecordType.OPEN,
        stream: 7,
        body: { requestId: requestId() },
      }),
    config: () =>
      encodeControlRecord({
        type: MediaRecordType.CONFIG,
        stream: 7,
        body: { ...sampleConfig, epoch: 1 },
      }),
    state: () =>
      encodeControlRecord({
        type: MediaRecordType.STATE,
        stream: 7,
        body: { state: "live", epoch: 1 },
      }),
    poster: () => encodePosterRecord({ ...posterHeader, stream: 7 }, jpegBytes),
    keyframe: (sequence = 1) =>
      encodeFrameRecord(
        { ...h264Header(sequence, true), stream: 7 },
        new Uint8Array([0, 0, 0, 1, 0x65]),
      ),
  };
  const show = () => {
    decoder.setVisible(true);
    transport!.onOpen();
  };
  return {
    client,
    clearRect,
    drawImage,
    decoder,
    sent,
    snapshots,
    deliver,
    record,
    show,
    /** Runs the newest decoder's output for the last chunk it was given. */
    output: () => {
      const latest = stubs.decoders.at(-1)!;
      latest.dequeue(latest.decodeQueueSize, false);
      latest.output(stubs.videoFrame(latest.decoded.at(-1)!.timestamp));
    },
  };
}

describe("a worker surface is stale until a frame of its subscription is decoded", () => {
  it("ACKs the highest contiguous chunk once per burst, independently of presentation", () => {
    const stubs = stubWebCodecs();
    const s = workerSurface(stubs);
    s.show();
    s.deliver(s.record.open());
    s.deliver(s.record.state());
    s.deliver(s.record.config());
    for (let i = 1; i <= 60; i++) s.deliver(s.record.keyframe(i));
    const acks = () => s.sent.filter((r) => r.type === MediaRecordType.ACK).map((r) => r.sequence);
    stubs.decoders[0]!.dequeue(60);
    expect(acks()).toEqual([60]);
    expect(s.snapshots.at(-1)?.stale).toBe(true);
    const before = s.snapshots.length;
    s.output();
    expect(s.snapshots.slice(before)).toEqual([
      expect.objectContaining({
        picture: "frame",
        stale: false,
        displayedEpoch: 1,
        displayedGeometryRevision: 7,
      }),
    ]);
    expect(stubs.rafQueue).toHaveLength(0);
    for (let i = 61; i <= 120; i++) s.deliver(s.record.keyframe(i));
    stubs.decoders[0]!.error(new Error("lost"));
    expect(acks()).toEqual([60, 120]);
    s.decoder.dispose();
  });

  it.each(["null", "lost", "throw"])(
    "never marks an undrawn picture fresh on %s context",
    (condition) => {
      const stubs = stubWebCodecs();
      const { canvas, drawImage, isContextLost } = makeFakeCanvas();
      if (condition === "null") vi.mocked(canvas.getContext).mockReturnValue(null);
      else if (condition === "throw")
        drawImage.mockImplementation(() => {
          throw new Error("draw failed");
        });
      const link = makeFakeLink();
      const snapshots: ViewerSurfaceSnapshot[] = [];
      const surface = new StreamCanvasDecoder(
        "test",
        canvas,
        (snap) => snapshots.push(snap),
        link.subscribe,
        900,
      );
      link.callbacks.onState!({ phase: "live", stale: true });
      surface.onFrame(h264Header(1, true), jpegBytes);
      if (condition === "lost") isContextLost.mockReturnValue(true);
      stubs.decoders[0]!.dequeue(1);
      const picture = stubs.videoFrame(1);
      stubs.decoders[0]!.output(picture);
      expect(picture.close).toHaveBeenCalledOnce();
      expect(link.decoded).toEqual([]);
      expect(link.acknowledged).toHaveLength(1);
      expect(link.keyRequests()).toBe(condition === "lost" ? 0 : 1);
      expect(snapshots.at(-1)).toMatchObject({
        picture: "none",
        stale: true,
        displayedEpoch: null,
      });
      surface.dispose();
    },
  );

  it("retains the last picture and requests an immediate repaint after a transient draw error", () => {
    const stubs = stubWebCodecs();
    const s = workerSurface(stubs);
    s.show();
    s.deliver(s.record.open());
    s.deliver(s.record.keyframe());
    s.output();
    s.drawImage.mockImplementationOnce(() => {
      throw new Error("bad frame");
    });
    s.deliver(s.record.keyframe(2));
    s.output();
    stubs.rafQueue.shift()!();
    expect(s.clearRect).not.toHaveBeenCalled();
    expect(s.sent.filter((r) => r.type === MediaRecordType.KEYREQ)).toHaveLength(1);
    s.deliver(s.record.keyframe(3));
    s.output();
    expect(s.drawImage).toHaveBeenCalledTimes(3);
    expect(stubs.decoders[1]!.config).toEqual(stubs.decoders[0]!.config);
    s.decoder.dispose();
  });

  it("credits keyframes during context loss and keeps a throttled restore request alive", () => {
    vi.useFakeTimers();
    const { decoders, videoFrame } = stubWebCodecs();
    const { canvas, isContextLost } = makeFakeCanvas();
    const link = makeFakeLink();
    const surface = new StreamCanvasDecoder("test", canvas, () => {}, link.subscribe, 900);
    isContextLost.mockReturnValue(true);
    canvas.dispatchEvent(new Event("contextlost"));
    surface.onFrame(h264Header(1, true), jpegBytes);
    expect(link.acknowledged).toEqual([{ epoch: 1, sequence: 1 }]);
    expect(decoders).toHaveLength(0);
    isContextLost.mockReturnValue(false);
    // A delta and then a key can also race the delayed contextrestored event.
    surface.onFrame(h264Header(2, false), jpegBytes);
    expect(link.keyRequests()).toBe(1);
    surface.onFrame(h264Header(3, true), jpegBytes);
    decoders[0]!.dequeue(1);
    decoders[0]!.output(videoFrame(1));
    canvas.dispatchEvent(new Event("contextrestored"));
    vi.advanceTimersByTime(1_000);
    expect(link.keyRequests()).toBe(2);
    surface.dispose();
  });

  it("only applies late geometry to a frame drawn by the current subscription", () => {
    const stubs = stubWebCodecs();
    const s = workerSurface(stubs);
    s.show();
    s.deliver(s.record.open());
    s.deliver(s.record.state());
    s.deliver(s.record.keyframe());
    s.output();
    expect(s.snapshots.at(-1)).toMatchObject({ picture: "frame", config: null });
    s.deliver(s.record.config());
    expect(s.snapshots.at(-1)).toMatchObject({ displayedGeometryRevision: 7, stale: false });
    s.decoder.setVisible(false);
    s.show();
    s.deliver(s.record.open());
    s.deliver(s.record.state());
    s.deliver(s.record.keyframe());
    s.output();
    expect(s.snapshots.at(-1)).toMatchObject({ config: null, stale: false });
    s.decoder.dispose();
  });

  it("recovers a busy stalled decoder once, retaining pixels and requiring a key before immediate repaint", () => {
    vi.useFakeTimers();
    const stubs = stubWebCodecs();
    const s = workerSurface(stubs);
    s.show();
    s.deliver(s.record.open());
    s.deliver(s.record.state());
    s.deliver(s.record.keyframe());
    s.output();
    const delta = (sequence: number) =>
      encodeFrameRecord({ ...h264Header(sequence, false), stream: 7 }, jpegBytes);
    for (let i = 2; i < 14; i++) {
      s.deliver(delta(i));
      vi.advanceTimersByTime(100);
    }
    expect(stubs.decoders[0]!.state).toBe("closed");
    expect(stubs.decoders[0]!.flush).not.toHaveBeenCalled();
    expect(s.clearRect).not.toHaveBeenCalled();
    expect(s.sent.filter((r) => r.type === MediaRecordType.KEYREQ)).toHaveLength(1);
    s.deliver(s.record.keyframe(14));
    s.output();
    expect(stubs.decoders).toHaveLength(2);
    expect(stubs.decoders[1]!.config?.hardwareAcceleration).toBe("prefer-hardware");
    expect(s.drawImage).toHaveBeenCalledTimes(2);
    expect(stubs.rafQueue).toHaveLength(0);
    s.decoder.dispose();
  });

  it("drains a held static tail only after inactivity, without flushing a stream still receiving frames", async () => {
    vi.useFakeTimers();
    const stubs = stubWebCodecs(5);
    const s = workerSurface(stubs);
    s.show();
    s.deliver(s.record.open());
    for (let i = 1; i <= 4; i++) {
      s.deliver(s.record.keyframe(i));
      stubs.decoders[0]!.dequeue(1);
      await vi.advanceTimersByTimeAsync(150);
    }
    expect(stubs.decoders[0]!.flush).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(stubs.decoders[0]!.flush).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.sent.filter((r) => r.type === MediaRecordType.KEYREQ)).toHaveLength(0);
    s.decoder.dispose();
  });

  it("keeps returning credit while the decoder holds pictures", () => {
    const stubs = stubWebCodecs();
    const s = workerSurface(stubs);
    s.show();
    s.deliver(s.record.open());
    s.deliver(s.record.state());
    for (const sequence of [1, 2, 3, 4, 5, 6]) {
      s.deliver(s.record.keyframe(sequence));
      stubs.decoders[0]!.dequeue(1);
    }
    const acks = () => s.sent.filter((r) => r.type === MediaRecordType.ACK);
    expect(acks().map((ack) => ack.sequence)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(s.snapshots.at(-1)).toMatchObject({ phase: "live", picture: "none", stale: true });
    expect(stubs.rafQueue).toEqual([]);
    stubs.decoders[0]!.output(stubs.videoFrame(1));
    expect(s.snapshots.at(-1)?.stale).toBe(false);
    expect(acks()).toHaveLength(6);
    s.decoder.dispose();
  });

  it("flushes a static window's only keyframe and waits for a new key before decoding deltas", async () => {
    vi.useFakeTimers();
    try {
      const stubs = stubWebCodecs(5);
      const s = workerSurface(stubs);
      s.show();
      s.deliver(s.record.open());
      s.deliver(s.record.state());
      s.deliver(s.record.keyframe());
      const decoder = stubs.decoders[0]!;
      decoder.dequeue(1);
      expect(s.snapshots.at(-1)).toMatchObject({ phase: "live", picture: "none", stale: true });
      expect(stubs.rafQueue).toEqual([]);

      await vi.advanceTimersByTimeAsync(250);
      expect(decoder.flush).toHaveBeenCalledOnce();
      expect(stubs.rafQueue).toHaveLength(0);
      expect(s.drawImage).toHaveBeenCalledOnce();
      expect(s.snapshots.at(-1)).toMatchObject({ phase: "live", picture: "frame", stale: false });

      await vi.advanceTimersByTimeAsync(6_000);
      expect(s.snapshots.some((snapshot) => snapshot.reason === "no-picture")).toBe(false);
      const keyRequests = () => s.sent.filter((record) => record.type === MediaRecordType.KEYREQ);
      expect(keyRequests()).toEqual([]);

      s.deliver(
        encodeFrameRecord(
          { ...h264Header(2, false), stream: 7 },
          new Uint8Array([0, 0, 0, 1, 0x41]),
        ),
      );
      expect(keyRequests()).toHaveLength(1);
      expect(
        s.sent.filter((record) => record.type === MediaRecordType.ACK).map((ack) => ack.sequence),
      ).toEqual([1, 2]);
      expect(decoder.state).toBe("configured");
      expect(decoder.decoded.map((chunk) => chunk.type)).toEqual(["key"]);
      expect(s.snapshots.at(-1)).toMatchObject({ phase: "live", picture: "frame", stale: false });

      // Delivering the replacement keyframe for a quiet update also settles and paints.
      s.deliver(s.record.keyframe(3));
      decoder.dequeue(1);
      expect(
        s.sent.filter((record) => record.type === MediaRecordType.ACK).map((ack) => ack.sequence),
      ).toEqual([1, 2, 3]);
      expect(stubs.rafQueue).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(250);
      expect(decoder.flush).toHaveBeenCalledTimes(2);
      expect(stubs.rafQueue).toHaveLength(1);
      stubs.rafQueue[0]!();
      expect(s.drawImage).toHaveBeenCalledTimes(2);
      expect(s.snapshots.at(-1)).toMatchObject({ phase: "live", picture: "frame", stale: false });

      // A second quiet update within the 1 s keyframe throttle schedules a deferred KEYREQ.
      s.deliver(
        encodeFrameRecord(
          { ...h264Header(4, false), stream: 7 },
          new Uint8Array([0, 0, 0, 1, 0x41]),
        ),
      );
      expect(
        s.sent.filter((record) => record.type === MediaRecordType.ACK).map((ack) => ack.sequence),
      ).toEqual([1, 2, 3, 4]);
      expect(keyRequests()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(750);
      expect(keyRequests()).toHaveLength(2);

      s.deliver(s.record.keyframe(5));
      decoder.dequeue(1);
      await vi.advanceTimersByTimeAsync(250);
      expect(decoder.flush).toHaveBeenCalledTimes(3);
      expect(stubs.rafQueue).toHaveLength(2);
      stubs.rafQueue[1]!();
      expect(s.drawImage).toHaveBeenCalledTimes(3);

      // A keyframe arriving before a deferred KEYREQ fires cancels the pending retry.
      s.deliver(
        encodeFrameRecord(
          { ...h264Header(6, false), stream: 7 },
          new Uint8Array([0, 0, 0, 1, 0x41]),
        ),
      );
      expect(keyRequests()).toHaveLength(2);
      s.deliver(s.record.keyframe(7));
      decoder.dequeue(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(keyRequests()).toHaveLength(2);
      expect(decoder.flush).toHaveBeenCalledTimes(4);
      expect(stubs.rafQueue).toHaveLength(3);
      stubs.rafQueue[2]!();
      expect(s.drawImage).toHaveBeenCalledTimes(4);
      s.decoder.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("defers settle-flush while decodeQueueSize > 0 instead of forcing a KEYREQ", async () => {
    vi.useFakeTimers();
    try {
      const stubs = stubWebCodecs(5);
      const s = workerSurface(stubs);
      s.show();
      s.deliver(s.record.open());
      s.deliver(s.record.state());
      s.deliver(s.record.keyframe(1));
      const decoder = stubs.decoders[0]!;
      expect(decoder.decodeQueueSize).toBe(1);

      // A nonempty queue waits for dequeue or the independent progress deadline.
      await vi.advanceTimersByTimeAsync(250);
      expect(decoder.flush).not.toHaveBeenCalled();

      // Next delta still decodes without requesting a keyframe.
      s.deliver(
        encodeFrameRecord(
          { ...h264Header(2, false), stream: 7 },
          new Uint8Array([0, 0, 0, 1, 0x41]),
        ),
      );
      expect(decoder.decoded.map((c) => c.type)).toEqual(["key", "delta"]);
      expect(s.sent.filter((r) => r.type === MediaRecordType.KEYREQ)).toEqual([]);

      // Once the decoder drains its input queue and holds the picture, the inactivity timer flushes.
      decoder.dequeue(2);
      expect(decoder.decodeQueueSize).toBe(0);
      await vi.advanceTimersByTimeAsync(250);
      expect(decoder.flush).toHaveBeenCalledOnce();
      s.decoder.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops buffered output when a retry reopens with the same frame numbering", () => {
    vi.useFakeTimers();
    try {
      const stubs = stubWebCodecs();
      const s = workerSurface(stubs);
      s.show();
      s.deliver(s.record.open());
      s.deliver(s.record.keyframe());
      const old = stubs.decoders[0]!;
      old.dequeue(1);
      s.deliver(
        encodeControlRecord({
          type: MediaRecordType.CLOSE,
          stream: 7,
          body: { reason: "producer-lost", code: 1013, tryAgain: true },
        }),
      );
      vi.advanceTimersByTime(250);
      expect(old.flush).not.toHaveBeenCalled();
      s.deliver(s.record.open());
      s.deliver(s.record.keyframe());
      const late = stubs.videoFrame(old.decoded[0]!.timestamp);
      old.output(late);
      expect(late.close).toHaveBeenCalledOnce();
      expect(s.snapshots.at(-1)).toMatchObject({ stale: true, picture: "none" });
      expect(stubs.rafQueue).toEqual([]);
      s.output();
      expect(s.snapshots.at(-1)?.stale).toBe(false);
      s.decoder.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  const orders = [
    ["config", "state", "poster", "keyframe"],
    ["keyframe", "config", "state", "poster"],
    ["poster", "keyframe", "state", "config"],
    ["state", "poster", "config", "keyframe"],
    ["keyframe", "poster", "config", "state"],
  ] as const;
  it.each(orders.map((order) => [order.join(" → "), order] as const))(
    "%s",
    async (_label, order) => {
      stubImageBitmaps();
      const stubs = stubWebCodecs();
      const s = workerSurface(stubs);
      s.show();
      s.deliver(s.record.open());
      for (const name of order) {
        s.deliver(s.record[name]());
        expect(s.snapshots.at(-1)?.stale).toBe(true);
      }
      // The poster drawing never counts either.
      await vi.waitFor(() =>
        expect(s.snapshots.some((snap) => snap.picture === "poster")).toBe(true),
      );
      expect(s.snapshots.at(-1)?.stale).toBe(true);
      s.output();
      expect(s.snapshots.at(-1)).toMatchObject({ phase: "live", stale: false });
      expect(s.sent.filter((r) => r.type === MediaRecordType.ACK)).toEqual([
        { type: MediaRecordType.ACK, stream: 7, epoch: 1, sequence: 1 },
      ]);
      s.decoder.dispose();
    },
  );
});

describe("a hidden worker surface", () => {
  it("unsubscribes, keeps its last picture marked stale, and subscribes again when shown", () => {
    const stubs = stubWebCodecs();
    const s = workerSurface(stubs);
    // Attached hidden: nothing is subscribed until it is on screen.
    expect(s.sent).toEqual([]);
    s.show();
    s.deliver(s.record.open());
    s.deliver(s.record.keyframe());
    s.output();
    expect(s.snapshots.at(-1)).toMatchObject({ stale: false, picture: "frame" });

    s.decoder.setVisible(false);
    expect(s.sent.at(-1)?.type).toBe(MediaRecordType.UNSUBSCRIBE);
    expect(s.snapshots.at(-1)).toMatchObject({
      phase: "connecting",
      stale: true,
      picture: "frame",
    });
    expect(stubs.decoders[0]!.state).toBe("closed");

    s.decoder.setVisible(true);
    expect(s.sent.at(-1)).toMatchObject({
      type: MediaRecordType.SUBSCRIBE,
      body: { maxLongSide: 4096, viewLongSide: 1280 },
    });
    s.deliver(s.record.open());
    s.deliver(s.record.keyframe(2));
    s.output();
    expect(s.snapshots.at(-1)).toMatchObject({ stale: false });
    s.decoder.dispose();
  });
});

describe("a browser that cannot decode the stream", () => {
  it("says so when no H.264 profile configures, and asks for no more pictures", () => {
    const stubs = stubWebCodecs();
    const tried: string[] = [];
    vi.stubGlobal(
      "VideoDecoder",
      class {
        state = "unconfigured";
        configure(config: VideoDecoderConfig) {
          tried.push(`${config.codec}/${config.hardwareAcceleration}`);
          throw new TypeError("Unsupported codec");
        }
        close() {
          this.state = "closed";
        }
      },
    );
    const s = workerSurface(stubs);
    s.show();
    s.deliver(s.record.open());
    s.deliver(s.record.keyframe());
    expect(tried).toHaveLength(3);
    expect(s.snapshots.at(-1)).toMatchObject({
      phase: "failed",
      reason: "decoder-unsupported",
      stale: true,
    });
    expect(s.sent.at(-1)?.type).toBe(MediaRecordType.UNSUBSCRIBE);
    // Showing it again cannot help, so it subscribes nothing.
    const sent = s.sent.length;
    s.decoder.setVisible(false);
    s.decoder.setVisible(true);
    expect(s.sent).toHaveLength(sent);
    s.decoder.dispose();
  });

  it("keeps a supported profile across corruption and resize epochs", () => {
    const stubs = stubWebCodecs();
    const s = workerSurface(stubs);
    s.show();
    s.deliver(s.record.open());
    s.deliver(s.record.config());
    s.deliver(s.record.keyframe());
    stubs.decoders[0]!.error(new DOMException("profile", "NotSupportedError"));
    s.deliver(s.record.keyframe(2));
    s.output();
    const working = stubs.decoders[1]!.config;
    expect(working?.hardwareAcceleration).toBe("no-preference");
    stubs.decoders[1]!.error(new DOMException("corruption", "EncodingError"));
    s.deliver(s.record.keyframe(3));
    expect(stubs.decoders[2]!.config).toEqual(working);
    s.decoder.onConfig({
      ...sampleConfig,
      epoch: 2,
      captureWidth: 1920,
      captureHeight: 1080,
    });
    s.decoder.onFrame({ ...h264Header(1, true, 2), width: 1920, height: 1080 }, jpegBytes);
    expect(stubs.decoders[3]!.config).toEqual(working);
    s.decoder.dispose();
  });

  it("stages CONFIG until the matching epoch frame arrives, reuses decoder on same-size epochs, and keeps mid-stream resizes on rAF", () => {
    const stubs = stubWebCodecs();
    const { canvas, drawImage } = makeFakeCanvas();
    const link = makeFakeLink();
    const snapshots: ViewerSurfaceSnapshot[] = [];
    const decoder = new StreamCanvasDecoder(
      "staged",
      canvas,
      (snap) => snapshots.push(snap),
      link.subscribe,
      1650,
    );
    expect(canvas.getContext).toHaveBeenCalledWith("2d", { alpha: false });

    const cfg1: MediaConfigBody = { ...sampleConfig, epoch: 1, geometryRevision: 1 };
    const cfg2: MediaConfigBody = { ...sampleConfig, epoch: 2, geometryRevision: 2 };
    const cfg3: MediaConfigBody = {
      ...sampleConfig,
      epoch: 3,
      geometryRevision: 3,
      captureWidth: 1696,
      captureHeight: 1650,
    };

    link.callbacks.onConfig!(cfg1);
    link.callbacks.onState!({ phase: "live", stale: false });
    decoder.onFrame(h264Header(1, true, 1), new Uint8Array([0, 0, 0, 1, 0x65]));
    stubs.decoders[0]!.dequeue(1, false);
    stubs.decoders[0]!.output(stubs.videoFrame(1));
    expect(drawImage).toHaveBeenCalledTimes(1);

    // Queue a second epoch-1 frame onto rAF, then deliver epoch 2 CONFIG before epoch 2's frame.
    decoder.onFrame(h264Header(2, false, 1), new Uint8Array([0, 0, 0, 1, 0x41]));
    stubs.decoders[0]!.dequeue(1, false);
    const pendingEpoch1 = stubs.videoFrame(2);
    stubs.decoders[0]!.output(pendingEpoch1);
    expect(stubs.rafQueue).toHaveLength(1);

    link.callbacks.onConfig!(cfg2);
    // Early CONFIG must NOT close the live decoder or discard epoch 1's pending rAF picture.
    expect(stubs.decoders[0]!.state).toBe("configured");
    expect(pendingEpoch1.close).not.toHaveBeenCalled();

    // Same-dimension epoch 2 keyframe reuses the configured VideoDecoder without teardown.
    decoder.onFrame(h264Header(1, true, 2), new Uint8Array([0, 0, 0, 1, 0x65]));
    expect(stubs.decoders).toHaveLength(1);
    expect(stubs.decoders[0]!.state).toBe("configured");
    stubs.rafQueue.shift()!();
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(pendingEpoch1.close).toHaveBeenCalledOnce();

    // Coded-dimension change epoch 3 switches VideoDecoder on epoch 3's keyframe,
    // staying on rAF because a live frame is already displayed.
    link.callbacks.onConfig!(cfg3);
    expect(stubs.decoders[0]!.state).toBe("configured");
    decoder.onFrame(
      { ...h264Header(1, true, 3), width: 1696, height: 1650 },
      new Uint8Array([0, 0, 0, 1, 0x65]),
    );
    expect(stubs.decoders).toHaveLength(2);
    expect(stubs.decoders[0]!.state).toBe("closed");
    stubs.decoders[1]!.dequeue(1, false);
    const epoch3Frame = {
      ...stubs.videoFrame(stubs.decoders[1]!.decoded[0]!.timestamp),
      displayWidth: 1696,
      displayHeight: 1650,
    };
    stubs.decoders[1]!.output(epoch3Frame);
    // Mid-stream resize paints on rAF rather than bypassing vsync.
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(stubs.rafQueue).toHaveLength(1);
    stubs.rafQueue.shift()!();
    expect(drawImage).toHaveBeenCalledTimes(3);
    expect(snapshots.at(-1)).toMatchObject({
      displayedEpoch: 3,
      displayedGeometryRevision: 3,
    });
    decoder.dispose();
  });

  it("keeps fixed stage backing across coded resolution changes, repaints retained frame on stage resize, and closes every VideoFrame", () => {
    const stubs = stubWebCodecs();
    const { canvas, drawImage, fillRect, clip } = makeFakeCanvas();
    const link = makeFakeLink();
    const snapshots: ViewerSurfaceSnapshot[] = [];
    const decoder = new StreamCanvasDecoder(
      "stage-mode",
      canvas,
      (snap) => snapshots.push(snap),
      link.subscribe,
      1650,
      true,
      {
        width: 800,
        height: 600,
        dpr: 2,
        allowUpscale: false,
        background: "#121214",
      },
    );

    // Full-bleed 4:3 browser page drawn at adaptive coded resolutions (1200x900 then 1600x1200).
    link.callbacks.onConfig!({
      epoch: 1,
      codec: MediaCodec.H264_ANNEX_B,
      viewportWidth: 800,
      viewportHeight: 600,
      captureWidth: 1200,
      captureHeight: 900,
      deviceScaleFactor: 2,
      geometryRevision: 1,
    });
    decoder.onFrame({ ...h264Header(1, true, 1), width: 1200, height: 900 }, jpegBytes);
    stubs.decoders[0]!.dequeue(1, false);
    const f1 = {
      ...stubs.videoFrame(1),
      displayWidth: 1200,
      displayHeight: 900,
      codedWidth: 1200,
      codedHeight: 900,
    };
    stubs.decoders[0]!.output(f1);

    // Backing stays at stage device pixels (1600x1200) and full-bleed skips fillRect/clip.
    expect(canvas.width).toBe(1600);
    expect(canvas.height).toBe(1200);
    expect(fillRect).not.toHaveBeenCalled();
    expect(clip).not.toHaveBeenCalled();
    expect(drawImage).toHaveBeenLastCalledWith(f1, 0, 0, 1600, 1200);
    expect(f1.close).not.toHaveBeenCalled();

    // Stage resizes wider (1000x600 @ 2x -> 2000x1200): retained f1 repaints atomically letterboxed.
    decoder.setSurface({
      width: 1000,
      height: 600,
      dpr: 2,
      allowUpscale: false,
      background: "#121214",
    });
    expect(canvas.width).toBe(2000);
    expect(canvas.height).toBe(1200);
    expect(fillRect).toHaveBeenCalledWith(0, 0, 2000, 1200);
    expect(drawImage).toHaveBeenLastCalledWith(f1, 200, 0, 1600, 1200);
    expect(snapshots.at(-1)?.stageBox).toEqual({
      x: 200,
      y: 0,
      width: 1600,
      height: 1200,
      backingWidth: 2000,
      backingHeight: 1200,
    });

    // Coded resolution change (1600x1200) on epoch 2 does NOT resize backing canvas and closes old f1.
    link.callbacks.onConfig!({
      epoch: 2,
      codec: MediaCodec.H264_ANNEX_B,
      viewportWidth: 800,
      viewportHeight: 600,
      captureWidth: 1600,
      captureHeight: 1200,
      deviceScaleFactor: 2,
      geometryRevision: 1,
    });
    decoder.onFrame({ ...h264Header(1, true, 2), width: 1600, height: 1200 }, jpegBytes);
    stubs.decoders[1]!.dequeue(1, false);
    const f2 = {
      ...stubs.videoFrame(stubs.decoders[1]!.decoded[0]!.timestamp),
      displayWidth: 1600,
      displayHeight: 1200,
      codedWidth: 1600,
      codedHeight: 1200,
    };
    stubs.decoders[1]!.output(f2);
    stubs.rafQueue.shift()!();
    expect(canvas.width).toBe(2000);
    expect(canvas.height).toBe(1200);
    expect(f1.close).toHaveBeenCalledOnce();
    expect(f2.close).not.toHaveBeenCalled();

    // Protected state immediately releases the retained VideoFrame.
    link.callbacks.onState!({ phase: "protected", stale: true, reason: "locked" });
    expect(f2.close).toHaveBeenCalledOnce();
    decoder.dispose();
  });

  it("prevents codec transitions (JPEG <-> H.264) from painting stale epochs over newer frames", async () => {
    const stubs = stubWebCodecs();
    const pendingBitmaps: Array<{
      resolve: (bitmap: ImageBitmap) => void;
      bitmap: ImageBitmap & { close: ReturnType<typeof vi.fn> };
    }> = [];
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(
        () =>
          new Promise<ImageBitmap>((resolve) => {
            const bitmap = { close: vi.fn() } as unknown as ImageBitmap & {
              close: ReturnType<typeof vi.fn>;
            };
            pendingBitmaps.push({ resolve, bitmap });
          }),
      ),
    );
    const { canvas } = makeFakeCanvas();
    const link = makeFakeLink();
    const snapshots: ViewerSurfaceSnapshot[] = [];
    const decoder = new StreamCanvasDecoder(
      "codec-switch",
      canvas,
      (snap) => snapshots.push(snap),
      link.subscribe,
      1280,
    );

    const jpegCfg: MediaConfigBody = {
      ...sampleConfig,
      epoch: 1,
      codec: MediaCodec.JPEG,
      geometryRevision: 1,
    };
    const h264Cfg: MediaConfigBody = {
      ...sampleConfig,
      epoch: 2,
      codec: MediaCodec.H264_ANNEX_B,
      geometryRevision: 2,
    };

    // Start epoch 1 JPEG decode, then switch to epoch 2 H.264 before JPEG finishes decoding.
    link.callbacks.onConfig!(jpegCfg);
    decoder.onFrame({ ...h264Header(1, true, 1), codec: MediaCodec.JPEG }, jpegBytes);
    expect(pendingBitmaps).toHaveLength(1);

    link.callbacks.onConfig!(h264Cfg);
    decoder.onFrame(h264Header(1, true, 2), new Uint8Array([0, 0, 0, 1, 0x65]));
    stubs.decoders[0]!.dequeue(1, false);
    stubs.decoders[0]!.output(stubs.videoFrame(stubs.decoders[0]!.decoded[0]!.timestamp));
    expect(snapshots.at(-1)).toMatchObject({ displayedEpoch: 2, displayedGeometryRevision: 2 });

    // Resolving the stale epoch 1 JPEG bitmap must close it and NEVER regress displayed epoch/geometry.
    pendingBitmaps[0]!.resolve(pendingBitmaps[0]!.bitmap);
    await Promise.resolve();
    await Promise.resolve();
    expect(pendingBitmaps[0]!.bitmap.close).toHaveBeenCalledOnce();
    expect(snapshots.at(-1)).toMatchObject({ displayedEpoch: 2, displayedGeometryRevision: 2 });

    // Now switch back H.264 (epoch 2) -> JPEG (epoch 3); epoch 2 H.264 decoder is closed cleanly.
    const jpegCfg3: MediaConfigBody = {
      ...sampleConfig,
      epoch: 3,
      codec: MediaCodec.JPEG,
      geometryRevision: 3,
    };
    link.callbacks.onConfig!(jpegCfg3);
    decoder.onFrame({ ...h264Header(1, true, 3), codec: MediaCodec.JPEG }, jpegBytes);
    expect(stubs.decoders[0]!.state).toBe("closed");
    pendingBitmaps[1]!.resolve(pendingBitmaps[1]!.bitmap);
    await Promise.resolve();
    await Promise.resolve();
    stubs.rafQueue.shift()?.();
    expect(snapshots.at(-1)).toMatchObject({ displayedEpoch: 3, displayedGeometryRevision: 3 });

    // Late epoch 2 H.264 frame arriving after epoch 3 JPEG is dropped without reopening H.264.
    decoder.onFrame(h264Header(2, true, 2), new Uint8Array([0, 0, 0, 1, 0x65]));
    expect(stubs.decoders).toHaveLength(1);
    decoder.dispose();
  });

  it("recovers and publishes stale state when a retained-picture redraw throws in setSurface or late CONFIG", () => {
    const stubs = stubWebCodecs();
    const { canvas, drawImage } = makeFakeCanvas();
    const link = makeFakeLink();
    const snapshots: ViewerSurfaceSnapshot[] = [];
    const decoder = new StreamCanvasDecoder(
      "redraw-fail",
      canvas,
      (snap) => snapshots.push(snap),
      link.subscribe,
      1280,
      true,
      { width: 800, height: 600, dpr: 1, allowUpscale: false, background: "#000" },
    );

    link.callbacks.onState!({ phase: "live", stale: false });
    decoder.onFrame(h264Header(1, true, 1), new Uint8Array([0, 0, 0, 1, 0x65]));
    stubs.decoders[0]!.dequeue(1, false);
    const f1 = stubs.videoFrame(1);
    stubs.decoders[0]!.output(f1);
    expect(snapshots.at(-1)).toMatchObject({ picture: "frame", stale: false });

    // Simulate drawImage failing during a stage resize redraw.
    drawImage.mockImplementationOnce(() => {
      throw new Error("gpu draw failure");
    });
    decoder.setSurface({
      width: 900,
      height: 600,
      dpr: 1,
      allowUpscale: false,
      background: "#000",
    });
    expect(f1.close).toHaveBeenCalledOnce();
    expect(link.keyRequests()).toBe(1);
    expect(snapshots.at(-1)).toMatchObject({ picture: "none", stale: true });
    decoder.dispose();
  });

  it.each(["silent stall", "synchronous throw"])(
    "tries hardware, automatic, then software on a %s before first output",
    (failure) => {
      vi.useFakeTimers();
      const stubs = stubWebCodecs();
      const s = workerSurface(stubs);
      s.show();
      s.deliver(s.record.open());
      for (const sequence of [1, 3]) {
        s.deliver(s.record.keyframe(sequence));
        const decoder = stubs.decoders.at(-1)!;
        if (failure === "silent stall") {
          decoder.dequeue(1);
          vi.advanceTimersByTime(899);
          expect(decoder.state).toBe("configured");
          vi.advanceTimersByTime(1);
        } else {
          decoder.throwOnDecode = true;
          s.decoder.onFrame(h264Header(sequence + 1, false), jpegBytes);
        }
        expect(decoder.state).toBe("closed");
      }
      s.deliver(s.record.keyframe(5));
      expect(stubs.decoders.map((d) => d.config?.hardwareAcceleration)).toEqual([
        "prefer-hardware",
        "no-preference",
        "prefer-software",
      ]);
      s.output();
      expect(s.drawImage).toHaveBeenCalledOnce();
      s.decoder.dispose();
    },
  );

  it("falls back past a hardware profile that errors before producing any frame", () => {
    const stubs = stubWebCodecs();
    const s = workerSurface(stubs);
    s.show();
    s.deliver(s.record.open());
    s.deliver(s.record.config());
    s.deliver(s.record.keyframe(1));
    expect(stubs.decoders[0]!.config?.hardwareAcceleration).toBe("prefer-hardware");
    stubs.decoders[0]!.error(new DOMException("hw-decode-failed", "EncodingError"));
    s.deliver(s.record.keyframe(2));
    expect(stubs.decoders[1]!.config?.hardwareAcceleration).toBe("no-preference");
    s.output();
    // Once a profile has produced output, a later EncodingError recovers on the same profile.
    stubs.decoders[1]!.error(new DOMException("corrupt-delta", "EncodingError"));
    s.deliver(s.record.keyframe(3));
    expect(stubs.decoders[2]!.config?.hardwareAcceleration).toBe("no-preference");
    s.decoder.dispose();
  });

  it("plays JPEG without VideoDecoder", async () => {
    vi.stubGlobal("VideoDecoder", undefined);
    stubImageBitmaps();
    const { canvas, drawImage } = makeFakeCanvas();
    const link = makeFakeLink();
    const surface = new StreamCanvasDecoder("jpeg", canvas, () => {}, link.subscribe, 900);
    surface.onFrame({ ...h264Header(1, true), codec: MediaCodec.JPEG }, jpegBytes);
    await Promise.resolve();
    expect(drawImage).toHaveBeenCalledOnce();
    expect(link.decoded).toHaveLength(1);
    surface.dispose();
  });
  it("says so without WebCodecs at all", () => {
    const stubs = stubWebCodecs();
    vi.stubGlobal("VideoDecoder", undefined);
    const s = workerSurface(stubs);
    s.show();
    s.deliver(s.record.open());
    s.deliver(s.record.keyframe());
    expect(s.snapshots.at(-1)).toMatchObject({ phase: "failed", reason: "decoder-unsupported" });
    s.decoder.dispose();
  });

  it("gives up only once the last profile is refused, recovering from any other decoder error", () => {
    const stubs = stubWebCodecs();
    const s = workerSurface(stubs);
    s.show();
    s.deliver(s.record.open());
    const refused = Object.assign(new Error("Unsupported configuration"), {
      name: "NotSupportedError",
    });
    // Each refused profile falls back to the next, which a keyframe configures.
    for (const sequence of [1, 2]) {
      s.deliver(s.record.keyframe(sequence));
      stubs.decoders.at(-1)!.error(refused);
      expect(s.snapshots.at(-1)?.reason).toBeUndefined();
    }
    // On the last profile a decode error that is not a refusal still recovers.
    s.deliver(s.record.keyframe(3));
    stubs.decoders.at(-1)!.error(new Error("decode-boom"));
    expect(s.snapshots.at(-1)?.reason).toBeUndefined();
    s.deliver(s.record.keyframe(4));
    expect(stubs.decoders).toHaveLength(4);
    stubs.decoders.at(-1)!.error(refused);
    expect(s.snapshots.at(-1)).toMatchObject({ phase: "failed", reason: "decoder-unsupported" });
    expect(s.sent.at(-1)?.type).toBe(MediaRecordType.UNSUBSCRIBE);
    s.decoder.dispose();
  });
});

describe("a worker surface of a Mac window's display target", () => {
  const target: MediaSubscribeTarget = {
    kind: "display",
    source: { kind: "owner-view", viewId: "cvw_1", generation: 2 },
  };
  const windowConfig: MediaConfigBody = {
    epoch: 5,
    codec: MediaCodec.H264_ANNEX_B,
    viewportWidth: 1440,
    viewportHeight: 900,
    captureWidth: 1440,
    captureHeight: 900,
    deviceScaleFactor: 1,
    geometryRevision: 5,
    displayWindow: true,
  };
  const control = (type: (typeof MediaRecordType)["CONFIG" | "STATE"], body: unknown) =>
    encodeControlRecord({ type, stream: 7, body } as Parameters<typeof encodeControlRecord>[0]);
  const keyframe = (sequence: number) =>
    encodeFrameRecord(
      { ...h264Header(sequence, true, 5), stream: 7 },
      new Uint8Array([0, 0, 0, 1, 0x65]),
    );
  function drawnWindow(stubs: ReturnType<typeof stubWebCodecs>) {
    const s = workerSurface(stubs, target);
    s.show();
    s.deliver(s.record.open());
    s.deliver(control(MediaRecordType.CONFIG, windowConfig));
    s.deliver(control(MediaRecordType.STATE, { state: "live", epoch: 5 }));
    s.deliver(keyframe(1));
    s.output();
    return s;
  }

  it("subscribes the display target and reports the drawn picture's CONFIG geometry", () => {
    const stubs = stubWebCodecs();
    const s = drawnWindow(stubs);
    expect(s.sent.find((r) => r.type === MediaRecordType.SUBSCRIBE)).toMatchObject({
      body: { target, mode: "control", viewLongSide: 1280 },
    });
    expect(s.snapshots.at(-1)).toMatchObject({ phase: "live", stale: false, picture: "frame" });
    // Input is mapped onto the window's size and names its geometry revision.
    expect(drawnMediaPicture(s.snapshots.at(-1)!)).toEqual({
      width: 1440,
      height: 900,
      geometryRevision: 5,
    });
    s.decoder.dispose();
  });

  it("clears the canvas when the picture is protected and draws nothing more until it is live", async () => {
    stubImageBitmaps();
    const stubs = stubWebCodecs();
    const s = drawnWindow(stubs);
    s.deliver(keyframe(2));
    s.deliver(
      control(MediaRecordType.STATE, { state: "protected", epoch: 5, reason: "minimized" }),
    );
    expect(s.clearRect).toHaveBeenCalled();
    const acks = () => s.sent.filter((r) => r.type === MediaRecordType.ACK);
    expect(acks().at(-1)).toMatchObject({ sequence: 2 });
    expect(s.snapshots.at(-1)).toMatchObject({
      phase: "protected",
      reason: "minimized",
      picture: "none",
      displayedGeometryRevision: null,
    });
    expect(drawnMediaPicture(s.snapshots.at(-1)!)).toBeNull();
    expect(viewerPictureStatus(s.snapshots.at(-1)!)).toMatchObject({
      state: "protected",
      hasPicture: false,
      reason: "minimized",
    });
    // Neither a poster nor a frame still in flight is shown; the frame is acknowledged unseen.
    const drawn = s.drawImage.mock.calls.length;
    const decoded = stubs.decoders.at(-1)!.decoded.length;
    s.deliver(s.record.poster());
    s.deliver(keyframe(3));
    await Promise.resolve();
    await Promise.resolve();
    expect(s.drawImage.mock.calls.length).toBe(drawn);
    expect(stubs.decoders.at(-1)!.decoded.length).toBe(decoded);
    expect(acks().at(-1)).toMatchObject({ sequence: 3 });
    expect(s.snapshots.at(-1)).toMatchObject({ picture: "none", stale: true });
    // Live again, the next keyframe draws.
    s.deliver(control(MediaRecordType.STATE, { state: "live", epoch: 5 }));
    s.deliver(keyframe(4));
    s.output();
    expect(s.snapshots.at(-1)).toMatchObject({ phase: "live", picture: "frame" });
    s.decoder.dispose();
  });

  it("reads a sleeping window as asleep, never an error", () => {
    const stubs = stubWebCodecs();
    const s = workerSurface(stubs, target);
    s.show();
    s.deliver(s.record.open());
    s.deliver(
      control(MediaRecordType.STATE, { state: "asleep", epoch: 0, reason: "window-not-current" }),
    );
    expect(viewerPictureStatus(s.snapshots.at(-1)!)).toMatchObject({ state: "asleep" });
    s.decoder.dispose();
  });
});

describe("acquireWebMediaViewer", () => {
  it("retains the Desktop port for 15 s after detach and rejects a cancelled late port", async () => {
    vi.useFakeTimers();
    const worker = {
      postMessage: vi.fn(),
      onmessage: null as null | ((event: { data: unknown }) => void),
    };
    vi.stubGlobal("self", worker);
    vi.resetModules();
    await import("./media-viewer.worker.js");
    const send = (data: unknown) => worker.onmessage!({ data });
    const makePort = () => ({ postMessage: vi.fn(), start: vi.fn(), close: vi.fn() });
    send({ type: "init-port-mode" });
    send({ type: "preconnect", key: "abort" });
    const cancelled = worker.postMessage.mock.lastCall![0];
    expect(cancelled.type).toBe("port-needed");
    send({ type: "release-preconnect", key: "abort" });
    const late = makePort();
    send({ type: "connect-port", request: cancelled.request, port: late });
    expect(late.postMessage).toHaveBeenCalledExactlyOnceWith({
      type: "close",
      code: 1000,
      reason: "stale-port",
    });
    expect(late.postMessage).toHaveBeenCalledBefore(late.close);
    expect(late.close).toHaveBeenCalledOnce();
    const broken = makePort();
    broken.postMessage.mockImplementation(() => {
      throw new Error("port unavailable");
    });
    send({ type: "connect-port", request: cancelled.request, port: broken });
    expect(broken.close).toHaveBeenCalledOnce();
    send({ type: "preconnect", key: "warm" });
    const port = makePort();
    send({ type: "connect-port", request: worker.postMessage.mock.lastCall![0].request, port });
    await Promise.resolve();
    expect(port.postMessage).not.toHaveBeenCalled();
    send({
      type: "attach",
      key: "s",
      visible: true,
      viewLongSide: 900,
      mode: "control",
      canvas: makeFakeCanvas().canvas,
      target: { kind: "browser", sessionId: "s1", surfaceId: "tab" },
    });
    send({ type: "release-preconnect", key: "warm" });
    send({ type: "detach", key: "s" });
    expect(port.postMessage.mock.calls.map(([bytes]) => decodeMediaRecord(bytes).type)).toEqual([
      MediaRecordType.SUBSCRIBE,
      MediaRecordType.UNSUBSCRIBE,
    ]);
    vi.advanceTimersByTime(14_999);
    expect(port.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(port.close).toHaveBeenCalledOnce();
    send({ type: "dispose" });
  });

  it.each(["dispose", "worker error"])("closes a Desktop port arriving after %s", async (end) => {
    const worker = {
      onmessage: null as null | ((event: { data: unknown }) => void),
      onerror: null as null | (() => void),
      postMessage: vi.fn(),
      terminate: vi.fn(),
    };
    vi.stubGlobal(
      "Worker",
      vi.fn(function () {
        return worker;
      }),
    );
    const port = { postMessage: vi.fn(), close: vi.fn() };
    const client = new WebMediaViewerClient({
      openDesktopPort: async () => port as unknown as MessagePort,
    });
    worker.onmessage!({ data: { type: "port-needed", request: 1 } });
    if (end === "dispose") client.dispose();
    else worker.onerror!();
    await Promise.resolve();
    expect(port.postMessage).toHaveBeenCalledExactlyOnceWith({
      type: "close",
      code: 1000,
      reason: "stale-port",
    });
    expect(port.postMessage).toHaveBeenCalledBefore(port.close);
    expect(port.close).toHaveBeenCalledOnce();
    client.dispose();
  });

  it.each([
    { session: "authentication-required" },
    { user: { id: "other" } },
    { deploymentId: "other" },
    { sessionId: "other" },
    { accountLoginId: "other" },
  ])("drops a warm worker on authority change %j", (change) => {
    vi.stubGlobal("HTMLCanvasElement", { prototype: { transferControlToOffscreen: vi.fn() } });
    vi.stubGlobal("createImageBitmap", vi.fn());
    const postMessage = vi.fn();
    const terminate = vi.fn();
    vi.stubGlobal(
      "Worker",
      class {
        postMessage = postMessage;
        terminate = terminate;
      },
    );
    const snapshot = {
      session: "authenticated",
      user: { id: "user" },
      deploymentId: "deploy",
      sessionId: "login",
      accountLoginId: "initial",
    };
    let check = () => {};
    let checkLogin = () => {};
    const host = {
      connection: {
        getSnapshot: () => ({ scope: { accountLoginId: snapshot.accountLoginId } }),
        subscribe: (callback: () => void) => {
          checkLogin = callback;
          return () => {};
        },
      },
      getSnapshot: () => snapshot,
      subscribe: (callback: () => void) => {
        check = callback;
        return () => {};
      },
      mediaWebSocketUrl: () => "wss://host.test/v1/media",
    } as unknown as HostClient;
    const target = { kind: "page", guest: true, url: "https://example.com" } as const;
    const cancel = preconnectPage(host, target, null);
    expect(postMessage.mock.calls.map(([cmd]) => cmd.type)).toEqual(["connect-ws", "preconnect"]);
    cancel?.();
    expect(postMessage).toHaveBeenLastCalledWith({
      type: "release-preconnect",
      key: expect.any(String),
    });
    preconnectPage(host, target, null);
    const canvas = { transferControlToOffscreen: () => ({}), remove: vi.fn() };
    acquireWebMediaViewer(host)!.attachCanvas(canvas as unknown as HTMLCanvasElement, {
      target: { kind: "browser", sessionId: "session", surfaceId: "tab" },
      mode: "control",
      visible: true,
      viewLongSide: 1000,
      onState: vi.fn(),
    });
    Object.assign(snapshot, change);
    checkLogin();
    check();
    expect(canvas.remove).toHaveBeenCalledOnce();
    expect(terminate).toHaveBeenCalledOnce();
    disposeWebMediaViewer(host);
  });

  it("preserves the live viewer across same-login checking and notifies subscribers on logout/re-login replacement", () => {
    vi.stubGlobal("HTMLCanvasElement", { prototype: { transferControlToOffscreen: vi.fn() } });
    vi.stubGlobal("createImageBitmap", vi.fn());
    const workers: Array<{
      postMessage: ReturnType<typeof vi.fn>;
      terminate: ReturnType<typeof vi.fn>;
    }> = [];
    vi.stubGlobal(
      "Worker",
      class {
        postMessage = vi.fn();
        terminate = vi.fn();
        constructor() {
          workers.push(this);
        }
      },
    );
    const snapshot = {
      session: "authenticated" as "authenticated" | "checking" | "authentication-required",
      user: { id: "user" } as { id: string } | null,
      deploymentId: "deploy",
      sessionId: "login-1",
      accountLoginId: "acct-1",
    };
    const sessionListeners = new Set<() => void>();
    const notifySession = () => {
      for (const listener of Array.from(sessionListeners)) listener();
    };
    const host = {
      connection: {
        getSnapshot: () => ({ scope: { accountLoginId: snapshot.accountLoginId } }),
        subscribe: () => () => {},
      },
      getSnapshot: () => snapshot,
      subscribe: (callback: () => void) => {
        sessionListeners.add(callback);
        return () => sessionListeners.delete(callback);
      },
      mediaWebSocketUrl: () => "wss://host.test/v1/media",
    } as unknown as HostClient;

    const viewerChanges = vi.fn();
    const unsub = subscribeWebMediaViewer(host, viewerChanges);
    const first = acquireWebMediaViewer(host)!;
    const canvas = { transferControlToOffscreen: () => ({}), remove: vi.fn() };
    first.attachCanvas(canvas as unknown as HTMLCanvasElement, {
      target: { kind: "browser", sessionId: "session", surfaceId: "tab" },
      mode: "control",
      visible: true,
      viewLongSide: 1000,
      onState: vi.fn(),
    });

    // Same-login HostClient.reauthenticate() temporarily enters "checking": keep the live viewer!
    snapshot.session = "checking";
    notifySession();
    expect(workers[0]!.terminate).not.toHaveBeenCalled();
    expect(canvas.remove).not.toHaveBeenCalled();
    expect(acquireWebMediaViewer(host)).toBe(first);
    snapshot.session = "authenticated";
    notifySession();
    expect(acquireWebMediaViewer(host)).toBe(first);
    expect(viewerChanges).not.toHaveBeenCalled();

    // Real auth loss disposes the viewer, notifies subscribers, and refuses new viewers until re-authenticated.
    snapshot.session = "authentication-required";
    notifySession();
    expect(workers[0]!.terminate).toHaveBeenCalledOnce();
    expect(canvas.remove).toHaveBeenCalledOnce();
    expect(viewerChanges).toHaveBeenCalledTimes(1);
    expect(acquireWebMediaViewer(host)).toBeNull();

    // Signing back in notifies subscribers so mounted views acquire a fresh working viewer.
    snapshot.session = "authenticated";
    snapshot.sessionId = "login-2";
    notifySession();
    expect(viewerChanges).toHaveBeenCalledTimes(2);
    const second = acquireWebMediaViewer(host);
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
    expect(workers).toHaveLength(2);

    unsub();
    disposeWebMediaViewer(host);
  });

  it("returns null when Worker construction throws and reports an async worker.onerror", async () => {
    vi.stubGlobal("HTMLCanvasElement", {
      prototype: { transferControlToOffscreen: () => ({}) },
    });
    vi.stubGlobal("VideoDecoder", class {});
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          throw new DOMException("Refused to create a worker from CSP", "SecurityError");
        }
      },
    );

    const fakeHostClient = {
      mediaWebSocketUrl: () => "wss://host.test/v1/media",
    } as unknown as HostClient;
    expect(acquireWebMediaViewer(fakeHostClient)).toBeNull();
    expect(acquireWebMediaViewer(fakeHostClient)).toBeNull();
    disposeWebMediaViewer(fakeHostClient);

    const triggerErrors: Array<() => void> = [];
    vi.stubGlobal(
      "Worker",
      class {
        onerror: ((ev: Event) => void) | null = null;
        onmessage: ((ev: MessageEvent) => void) | null = null;
        postMessage = vi.fn();
        terminate = vi.fn();
        constructor() {
          triggerErrors.push(() => this.onerror?.(new Event("error")));
        }
      },
    );
    const client = new WebMediaViewerClient({ wsUrl: "wss://host.test/v1/media" });
    const received: ViewerSurfaceSnapshot[] = [];
    const fakeDomCanvas = {
      remove: vi.fn(),
      transferControlToOffscreen: () => ({}),
    } as unknown as HTMLCanvasElement;
    const attachment = client.attachCanvas(fakeDomCanvas, {
      target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_1" },
      mode: "control",
      viewLongSide: 1280,
      visible: true,
      onState: (snap) => received.push(snap),
    });

    triggerErrors[0]!();
    expect(client.workerFailed).toBe(true);
    expect(received).toEqual([
      expect.objectContaining({ phase: "failed", reason: "media-plane-unsupported" }),
    ]);

    const lateReceived: ViewerSurfaceSnapshot[] = [];
    client.attachCanvas(fakeDomCanvas, {
      target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_2" },
      mode: "watch",
      viewLongSide: 640,
      visible: true,
      onState: (snap) => lateReceived.push(snap),
    });
    await Promise.resolve();
    expect(lateReceived).toEqual([
      expect.objectContaining({ phase: "failed", reason: "media-plane-unsupported" }),
    ]);

    attachment.detach();
    client.dispose();
  });

  it("normalizes H.264 keyframe SPS for zero-reorder decoding while bypassing protected frames", () => {
    const stubs = stubWebCodecs();
    const s = workerSurface(stubs);
    s.show();
    s.deliver(s.record.open());
    s.deliver(s.record.state());

    const fixturePath = path.resolve(
      import.meta.dirname,
      "../../../mobile/modules/phone-display/tests/native/fixtures/mac-high.h264",
    );
    const macHigh = new Uint8Array(readFileSync(fixturePath));
    const expected = normalizeH264ZeroReorder(macHigh);
    expect(expected).not.toBe(macHigh);

    s.deliver(encodeFrameRecord({ ...h264Header(1, true), stream: 7 }, macHigh));
    const decoder = stubs.decoders[0]!;
    expect(decoder.decoded).toHaveLength(1);
    expect(decoder.decoded[0]!.data).toEqual(expected);

    // While protected, frames are acknowledged unseen and never passed to the decoder.
    s.deliver(
      encodeControlRecord({
        type: MediaRecordType.STATE,
        stream: 7,
        body: { state: "protected", epoch: 1, reason: "screen-locked" },
      }),
    );
    s.deliver(encodeFrameRecord({ ...h264Header(2, true), stream: 7 }, macHigh));
    expect(decoder.decoded).toHaveLength(1);
    s.decoder.dispose();
  });
});
