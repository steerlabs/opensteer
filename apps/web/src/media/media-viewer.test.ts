import {
  MediaCodec,
  MediaFrameFlags,
  MediaPosterMime,
  type MediaConfigBody,
  type MediaFrameHeader,
} from "@opensteer/media";
import { BrowserSurfaceIdSchema } from "@opensteer/core";
import type { HostClient } from "@opensteer/client/host";
import type { MediaSubscriptionHandle } from "@opensteer/client/media";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mediaSnapshotToFrameView } from "./browser-frame-layout.js";
import { WebMediaViewerClient } from "./media-viewer-client.js";
import { acquireWebMediaViewer, disposeWebMediaViewer } from "./media-viewer-registry.js";
import { StreamCanvasDecoder, type ViewerSurfaceSnapshot } from "./media-viewer.worker.js";

function makeFakeCanvas() {
  const drawImage = vi.fn();
  const canvas = {
    width: 0,
    height: 0,
    getContext: vi.fn(() => ({ drawImage })),
  };
  return { canvas: canvas as unknown as OffscreenCanvas, drawImage };
}

function makeFakeHandle() {
  const acks: Array<{ epoch: number; sequence: number }> = [];
  const keyReqs: number[] = [];
  const resizes: number[] = [];
  let unsubscribed = false;
  let clearedHaveCount = 0;
  const handle: MediaSubscriptionHandle = {
    requestId: "sub_1",
    stream: 1,
    sendAck: (epoch, sequence) => acks.push({ epoch, sequence }),
    requestKeyframe: (epoch) => keyReqs.push(epoch),
    setMaxLongSide: (n) => resizes.push(n),
    clearHave: () => {
      clearedHaveCount += 1;
    },
    unsubscribe: () => {
      unsubscribed = true;
    },
  };
  return {
    handle,
    acks,
    keyReqs,
    resizes,
    clearedHaveCount: () => clearedHaveCount,
    isUnsubscribed: () => unsubscribed,
  };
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

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("StreamCanvasDecoder (off-main-thread Web/Desktop Viewer Worker)", () => {
  it("ACKs on VideoDecoder dequeue, suppresses REPLAY_THROUGH catch-up frames, and coalesces to 1 rAF paint", () => {
    const rafQueue: Array<() => void> = [];
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    type MockDecoderInstance = {
      state: string;
      ondequeue: (() => void) | null;
      configured: unknown[];
      decoded: Array<{ type: string; timestamp: number }>;
      output: (frame: unknown) => void;
      error: (err: unknown) => void;
    };
    const decoders: MockDecoderInstance[] = [];

    class FakeEncodedVideoChunk {
      readonly type: string;
      readonly timestamp: number;
      readonly data: BufferSource;
      constructor(init: { type: string; timestamp: number; data: BufferSource }) {
        this.type = init.type;
        this.timestamp = init.timestamp;
        this.data = init.data;
      }
    }
    class FakeVideoDecoder {
      state = "unconfigured";
      decodeQueueSize = 0;
      ondequeue: (() => void) | null = null;
      readonly configured: unknown[] = [];
      readonly decoded: Array<{ type: string; timestamp: number }> = [];
      readonly output: (frame: unknown) => void;
      readonly error: (err: unknown) => void;
      constructor(init: { output: (frame: unknown) => void; error: (err: unknown) => void }) {
        this.output = init.output;
        this.error = init.error;
        decoders.push(this);
      }
      configure(cfg: unknown) {
        this.configured.push(cfg);
        this.state = "configured";
      }
      decode(chunk: FakeEncodedVideoChunk) {
        this.decoded.push({ type: chunk.type, timestamp: chunk.timestamp });
        // Immediate dequeue simulates hardware input queue consumption before output!
        this.decodeQueueSize = 0;
        this.ondequeue?.();
      }
      close() {
        this.state = "closed";
      }
    }

    vi.stubGlobal("EncodedVideoChunk", FakeEncodedVideoChunk);
    vi.stubGlobal("VideoDecoder", FakeVideoDecoder);

    const { canvas, drawImage } = makeFakeCanvas();
    const { handle, acks, keyReqs } = makeFakeHandle();
    const snapshots: ViewerSurfaceSnapshot[] = [];

    const decoder = new StreamCanvasDecoder("s1", canvas, (snap) => snapshots.push(snap));
    decoder.bind(handle);
    decoder.onConfig(sampleConfig);
    decoder.onStatus("live");
    decoder.onReplayThrough({ epoch: 1, sequence: 2 });

    // Pre-key delta is skipped, immediately ACKed, AND triggers a rate-limited KEYREQ (P0-2).
    decoder.onFrame(h264Header(0, false), new Uint8Array([0, 0, 0, 1, 0x41]));
    expect(acks).toEqual([{ epoch: 1, sequence: 0 }]);
    expect(keyReqs).toEqual([1]);

    // Feed IDR seq=1, delta seq=2 (replay target), delta seq=3 (newest live).
    decoder.onFrame(h264Header(1, true), new Uint8Array([0, 0, 0, 1, 0x65]));
    decoder.onFrame(h264Header(2, false), new Uint8Array([0, 0, 0, 1, 0x41]));
    decoder.onFrame(h264Header(3, false), new Uint8Array([0, 0, 0, 1, 0x41]));

    // All three chunks were ACKed immediately on dequeue BEFORE any output or rAF!
    expect(acks).toEqual([
      { epoch: 1, sequence: 0 },
      { epoch: 1, sequence: 1 },
      { epoch: 1, sequence: 2 },
      { epoch: 1, sequence: 3 },
    ]);
    expect(drawImage).not.toHaveBeenCalled();

    const mockDec = decoders[0]!;
    const makeFrame = (ts: number) => ({
      timestamp: ts,
      displayWidth: 2560,
      displayHeight: 1600,
      codedWidth: 2560,
      codedHeight: 1600,
      close: vi.fn(),
    });

    // seq=1 is below replayThrough=2 -> suppressed (closed immediately, never painted!).
    const f1 = makeFrame(1);
    mockDec.output(f1);
    expect(f1.close).toHaveBeenCalledOnce();
    expect(rafQueue).toHaveLength(0);

    // seq=2 hits replayThrough=2 -> scheduled for paint; seq=3 arrives before rAF -> coalesces!
    const f2 = makeFrame(2);
    const f3 = makeFrame(3);
    mockDec.output(f2);
    mockDec.output(f3);
    expect(f2.close).toHaveBeenCalledOnce(); // Superseded frame closed immediately, zero leak!
    expect(f3.close).not.toHaveBeenCalled();
    expect(rafQueue).toHaveLength(1);

    // Run rAF: only newest frame f3 is painted and then closed.
    rafQueue[0]!();
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(f3, 0, 0, 2560, 1600);
    expect(f3.close).toHaveBeenCalledOnce();

    const latest = snapshots.at(-1)!;
    expect(latest.hasLiveFrame).toBe(true);
    expect(latest.stale).toBe(false);
    expect(latest.displayedEpoch).toBe(1);
    expect(latest.displayedGeometryRevision).toBe(7);

    // Pause transitions to stale=true while keeping hasLiveFrame=true; new frame clears stale!
    decoder.onStatus("paused");
    expect(snapshots.at(-1)!.stale).toBe(true);
    expect(snapshots.at(-1)!.hasLiveFrame).toBe(true);

    decoder.onStatus("live");
    decoder.onFrame(h264Header(4, true), new Uint8Array([0, 0, 0, 1, 0x65]));
    const f4 = makeFrame(4);
    mockDec.output(f4);
    rafQueue[1]!();
    expect(snapshots.at(-1)!.stale).toBe(false);

    decoder.dispose();
  });

  it("decodes JPEG frames & posters and ignores late posters after a live frame", async () => {
    const closedBitmaps: number[] = [];
    let nextBitmapId = 1;
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => {
        const id = nextBitmapId++;
        return {
          width: 640,
          height: 400,
          close: () => closedBitmaps.push(id),
        };
      }),
    );

    const { canvas, drawImage } = makeFakeCanvas();
    const { handle, acks } = makeFakeHandle();
    const snapshots: ViewerSurfaceSnapshot[] = [];
    const decoder = new StreamCanvasDecoder("s2", canvas, (snap) => snapshots.push(snap));
    decoder.bind(handle);
    decoder.onConfig({ ...sampleConfig, codec: MediaCodec.JPEG });

    // Poster before live frame draws cleanly.
    decoder.onPoster(
      {
        stream: 1,
        epoch: 1,
        width: 640,
        height: 400,
        mime: MediaPosterMime.JPEG,
        payloadLength: 4,
      },
      new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    );
    await vi.waitFor(() => expect(drawImage).toHaveBeenCalledTimes(1));

    // Live JPEG frame ACKs, draws, and marks hasLiveFrame=true.
    decoder.onFrame(
      {
        stream: 1,
        epoch: 1,
        sequence: 1,
        keySequence: 1,
        codec: MediaCodec.JPEG,
        flags: MediaFrameFlags.KEY,
        width: 1280,
        height: 800,
        payloadLength: 4,
        ptsMicros: 1000,
      },
      new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    );
    await vi.waitFor(() => expect(acks).toEqual([{ epoch: 1, sequence: 1 }]));
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(snapshots.at(-1)?.hasLiveFrame).toBe(true);

    // Late poster after live frame is ignored (never overwrites live pixels).
    decoder.onPoster(
      {
        stream: 1,
        epoch: 1,
        width: 640,
        height: 400,
        mime: MediaPosterMime.JPEG,
        payloadLength: 4,
      },
      new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    );
    await Promise.resolve();
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(closedBitmaps).toEqual([1, 2]);
    decoder.dispose();
  });

  it("synthesizes accurate input/geometry BrowserFrameView from ViewerSurfaceSnapshot", () => {
    const surfaceId = BrowserSurfaceIdSchema.parse("srf_00000000-0000-4000-8000-000000000001");
    expect(
      mediaSnapshotToFrameView(surfaceId, {
        key: "s1",
        status: "connecting",
        config: sampleConfig,
        displayedEpoch: null,
        displayedGeometryRevision: null,
        hasLiveFrame: false,
        stale: false,
      }),
    ).toBeNull();

    const frame = mediaSnapshotToFrameView(surfaceId, {
      key: "s1",
      status: "live",
      config: sampleConfig,
      displayedEpoch: 2,
      displayedGeometryRevision: 7,
      hasLiveFrame: true,
      stale: false,
    });
    expect(frame?.header).toEqual({
      encoding: "h264",
      frameId: 2,
      geometryRevision: 7,
      rasterWidth: 2560,
      rasterHeight: 1600,
      surfaceId,
      viewportWidth: 1280,
      viewportHeight: 800,
      capture: { width: 1280, height: 800, revision: 3 },
    });
  });

  it("P0-11 & P0-12: coalesces ondequeue ACKs to decodeQueueSize and drains highest queued ACK on decoder error", () => {
    const decoders: CoalescingVideoDecoder[] = [];
    class CoalescingVideoDecoder {
      state = "unconfigured";
      decodeQueueSize = 0;
      ondequeue: (() => void) | null = null;
      readonly output: (frame: unknown) => void;
      readonly error: (err: unknown) => void;
      constructor(init: { output: (frame: unknown) => void; error: (err: unknown) => void }) {
        this.output = init.output;
        this.error = init.error;
        decoders.push(this);
      }
      configure() {
        this.state = "configured";
      }
      decode() {
        this.decodeQueueSize += 1;
      }
      close() {
        this.state = "closed";
      }
    }
    class FakeChunk {
      readonly init: { type: string; timestamp: number; data: BufferSource };
      constructor(init: { type: string; timestamp: number; data: BufferSource }) {
        this.init = init;
      }
    }

    vi.stubGlobal("EncodedVideoChunk", FakeChunk);
    vi.stubGlobal("VideoDecoder", CoalescingVideoDecoder);

    const { canvas } = makeFakeCanvas();
    const { handle, acks, keyReqs, clearedHaveCount } = makeFakeHandle();
    const decoder = new StreamCanvasDecoder("s3", canvas, () => undefined);
    decoder.bind(handle);
    decoder.onConfig(sampleConfig);
    decoder.onStatus("live");

    // Enqueue 3 frames before any dequeue fires -> decodeQueueSize = 3.
    decoder.onFrame(h264Header(1, true), new Uint8Array([0, 0, 0, 1, 0x65]));
    decoder.onFrame(h264Header(2, false), new Uint8Array([0, 0, 0, 1, 0x41]));
    decoder.onFrame(h264Header(3, false), new Uint8Array([0, 0, 0, 1, 0x41]));
    expect(acks).toEqual([]);

    const latestDecoder = decoders.at(-1)!;
    // Coalesced dequeue drops queue size from 3 -> 1 -> sends ONE cumulative ACK for seq=2!
    latestDecoder.decodeQueueSize = 1;
    latestDecoder.ondequeue?.();
    expect(acks).toEqual([{ epoch: 1, sequence: 2 }]);

    // Decoder error with seq=3 still queued -> drains ACK(1, 3), clears have, requests keyframe!
    latestDecoder.error(new Error("decode-boom"));
    expect(acks).toEqual([
      { epoch: 1, sequence: 2 },
      { epoch: 1, sequence: 3 },
    ]);
    expect(clearedHaveCount()).toBeGreaterThan(0);
    expect(keyReqs).toContain(sampleConfig.epoch);

    decoder.dispose();
  });

  it("decodes frames from a re-created stream that restarts at the same wire epoch and sequence 1 after onStreamReset", () => {
    let decodedCount = 0;
    class CountingVideoDecoder {
      state = "unconfigured";
      decodeQueueSize = 0;
      ondequeue: (() => void) | null = null;
      readonly output: (frame: unknown) => void;
      constructor(init: { output: (frame: unknown) => void }) {
        this.output = init.output;
      }
      configure() {
        this.state = "configured";
      }
      decode(chunk: { init: { timestamp: number } }) {
        decodedCount += 1;
        this.output({
          timestamp: chunk.init.timestamp,
          displayWidth: 1280,
          displayHeight: 800,
          close: () => undefined,
        });
      }
      close() {
        this.state = "closed";
      }
    }
    class FakeChunk {
      readonly init: { type: string; timestamp: number; data: BufferSource };
      constructor(init: { type: string; timestamp: number; data: BufferSource }) {
        this.init = init;
      }
    }

    vi.stubGlobal("EncodedVideoChunk", FakeChunk);
    vi.stubGlobal("VideoDecoder", CountingVideoDecoder);

    const { canvas } = makeFakeCanvas();
    const { handle } = makeFakeHandle();
    const decoder = new StreamCanvasDecoder("s4", canvas, () => undefined);
    decoder.bind(handle);

    // Stream A decodes 500 frames at epoch 0x00010001.
    const restartedConfig = { ...sampleConfig, epoch: 0x00010001 };
    decoder.onConfig(restartedConfig);
    decoder.onStatus("live");
    for (let seq = 1; seq <= 500; seq += 1) {
      decoder.onFrame(
        { ...h264Header(seq, seq === 1), epoch: 0x00010001 },
        new Uint8Array([0, 0, 0, 1, seq === 1 ? 0x65 : 0x41]),
      );
    }
    expect(decodedCount).toBe(500);

    // Host stream closes/restarts with a fresh TabStream beginning again at epoch 0x00010001, seq 1..60.
    decoder.onStreamReset();
    decoder.onStatus("connecting", "producer-lost");
    decoder.onConfig(restartedConfig);
    decoder.onStatus("live");
    for (let seq = 1; seq <= 60; seq += 1) {
      decoder.onFrame(
        { ...h264Header(seq, seq === 1), epoch: 0x00010001 },
        new Uint8Array([0, 0, 0, 1, seq === 1 ? 0x65 : 0x41]),
      );
    }
    expect(decodedCount).toBe(560);

    decoder.dispose();
  });

  it("P1-4 & P2-5: uses monotonic per-decoder timestamps across epoch resets and clears replayThrough on recovery", () => {
    const rafQueue: Array<() => void> = [];
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const decoders: Array<{
      decoded: Array<{ type: string; timestamp: number }>;
      output: (frame: unknown) => void;
      error: (err: unknown) => void;
    }> = [];
    class FakeChunk {
      readonly type: string;
      readonly timestamp: number;
      constructor(init: { type: string; timestamp: number; data: BufferSource }) {
        this.type = init.type;
        this.timestamp = init.timestamp;
      }
    }
    class QueuingDecoder {
      state = "unconfigured";
      decodeQueueSize = 0;
      ondequeue: (() => void) | null = null;
      readonly decoded: Array<{ type: string; timestamp: number }> = [];
      readonly output: (frame: unknown) => void;
      readonly error: (err: unknown) => void;
      constructor(init: { output: (frame: unknown) => void; error: (err: unknown) => void }) {
        this.output = init.output;
        this.error = init.error;
        decoders.push(this);
      }
      configure() {
        this.state = "configured";
      }
      decode(chunk: FakeChunk) {
        this.decoded.push({ type: chunk.type, timestamp: chunk.timestamp });
        this.decodeQueueSize = 0;
        this.ondequeue?.();
      }
      close() {
        this.state = "closed";
      }
    }
    vi.stubGlobal("EncodedVideoChunk", FakeChunk);
    vi.stubGlobal("VideoDecoder", QueuingDecoder);

    const { canvas } = makeFakeCanvas();
    const { handle } = makeFakeHandle();
    const snapshots: ViewerSurfaceSnapshot[] = [];
    const decoder = new StreamCanvasDecoder("s5", canvas, (snap) => snapshots.push(snap));
    decoder.bind(handle);

    // Frame 1 at epoch=1, seq=1 stays in-flight while epoch advances to epoch=2, seq=1.
    const cfg1 = { ...sampleConfig, epoch: 1, geometryRevision: 7 };
    const cfg2 = { ...sampleConfig, epoch: 2, geometryRevision: 9 };
    decoder.onConfig(cfg1);
    decoder.onStatus("live");
    decoder.onFrame(h264Header(1, true, 1), new Uint8Array([0, 0, 0, 1, 0x65]));

    decoder.onConfig(cfg2);
    decoder.onFrame(h264Header(1, true, 2), new Uint8Array([0, 0, 0, 1, 0x65]));

    const dec1 = decoders[0]!;
    // Both chunks received distinct monotonic timestamps (1 and 2) despite both having sequence=1.
    expect(dec1.decoded.map((c) => c.timestamp)).toEqual([1, 2]);

    // Emitting output 1 then output 2 correlates each frame to its exact epoch & geometryRevision!
    dec1.output({
      timestamp: dec1.decoded[0]!.timestamp,
      displayWidth: 1280,
      displayHeight: 800,
      close: vi.fn(),
    });
    rafQueue.shift()!();
    expect(snapshots.at(-1)?.displayedEpoch).toBe(1);
    expect(snapshots.at(-1)?.displayedGeometryRevision).toBe(7);

    dec1.output({
      timestamp: dec1.decoded[1]!.timestamp,
      displayWidth: 1280,
      displayHeight: 800,
      close: vi.fn(),
    });
    rafQueue.shift()!();
    expect(snapshots.at(-1)?.displayedEpoch).toBe(2);
    expect(snapshots.at(-1)?.displayedGeometryRevision).toBe(9);

    // P2-5: active replayThrough is cleared when #recoverDecoder runs so post-recovery frames paint!
    decoder.onReplayThrough({ epoch: 2, sequence: 10 });
    dec1.error(new Error("decode-error"));
    decoder.onFrame(h264Header(2, true, 2), new Uint8Array([0, 0, 0, 1, 0x65]));
    const dec2 = decoders[1]!;
    const recoveredFrame = {
      timestamp: dec2.decoded[0]!.timestamp,
      displayWidth: 1280,
      displayHeight: 800,
      close: vi.fn(),
    };
    dec2.output(recoveredFrame);
    expect(rafQueue).toHaveLength(1);
    rafQueue.shift()!();
    expect(recoveredFrame.close).toHaveBeenCalledOnce();

    decoder.dispose();
  });

  it("P0-1: acquireWebMediaViewer returns null when Worker construction throws and handles async worker.onerror", async () => {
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
    // Cached unavailable: subsequent renders also return null cleanly.
    expect(acquireWebMediaViewer(fakeHostClient)).toBeNull();
    disposeWebMediaViewer(fakeHostClient);

    // Async worker.onerror notifies attached listeners with media-plane-unsupported so React falls back.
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
      transferControlToOffscreen: () => ({}),
    } as unknown as HTMLCanvasElement;
    const attachment = client.attachCanvas(fakeDomCanvas, {
      sessionId: "bsn_1",
      surfaceId: "tab_1",
      mode: "control",
      maxLongSide: 1280,
      onState: (snap) => received.push(snap),
    });

    expect(triggerErrors).toHaveLength(1);
    triggerErrors[0]!();
    expect(client.workerFailed).toBe(true);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      status: "unavailable",
      reason: "media-plane-unsupported",
    });

    // Further attachCanvas calls on a failed worker notify unavailable via microtask without throwing.
    const lateReceived: ViewerSurfaceSnapshot[] = [];
    client.attachCanvas(fakeDomCanvas, {
      sessionId: "bsn_1",
      surfaceId: "tab_2",
      mode: "watch",
      maxLongSide: 640,
      onState: (snap) => lateReceived.push(snap),
    });
    await Promise.resolve();
    expect(lateReceived).toHaveLength(1);
    expect(lateReceived[0]).toMatchObject({
      status: "unavailable",
      reason: "media-plane-unsupported",
    });

    attachment.detach();
    client.dispose();
  });

  it("clears stale on static-page caught-up reconnect (onCaughtUp) without falsely clearing on mismatched epoch or reset", () => {
    class ImmediateDecoder {
      state = "unconfigured";
      decodeQueueSize = 0;
      ondequeue: (() => void) | null = null;
      readonly output: (frame: unknown) => void;
      constructor(init: { output: (frame: unknown) => void }) {
        this.output = init.output;
      }
      configure() {
        this.state = "configured";
      }
      decode(chunk: { timestamp: number }) {
        this.output({
          timestamp: chunk.timestamp,
          displayWidth: 1280,
          displayHeight: 800,
          close: () => undefined,
        });
      }
      close() {
        this.state = "closed";
      }
    }
    class FakeChunk {
      readonly timestamp: number;
      constructor(init: { timestamp: number }) {
        this.timestamp = init.timestamp;
      }
    }
    vi.stubGlobal("VideoDecoder", ImmediateDecoder);
    vi.stubGlobal("EncodedVideoChunk", FakeChunk);

    const { canvas } = makeFakeCanvas();
    const { handle, clearedHaveCount } = makeFakeHandle();
    const snapshots: ViewerSurfaceSnapshot[] = [];
    const decoder = new StreamCanvasDecoder("s-reconnect", canvas, (s) => snapshots.push(s));
    decoder.bind(handle);

    const cfg = { ...sampleConfig, epoch: 3 };
    decoder.onConfig(cfg);
    decoder.onStatus("live");
    decoder.onFrame(h264Header(1, true, 3), new Uint8Array([0, 0, 0, 1, 0x65]));
    expect(snapshots.at(-1)).toMatchObject({
      status: "live",
      hasLiveFrame: true,
      stale: false,
      displayedEpoch: 3,
    });

    // Brief disconnect on a static page -> marks stale while preserving configured decoder & `have`.
    decoder.onStatus("connecting");
    expect(snapshots.at(-1)).toMatchObject({ status: "connecting", stale: true });
    expect(clearedHaveCount()).toBe(0);

    // Host answers STATE(live) without caughtUp -> stays stale until caught-up or frame arrives.
    decoder.onStatus("live");
    expect(snapshots.at(-1)).toMatchObject({ status: "live", stale: true });

    // Mismatched epoch onCaughtUp must NOT clear stale.
    decoder.onCaughtUp(99);
    expect(snapshots.at(-1)).toMatchObject({ status: "live", stale: true });

    // Matching epoch onCaughtUp clears stale immediately with zero new frames!
    decoder.onCaughtUp(3);
    expect(snapshots.at(-1)).toMatchObject({ status: "live", hasLiveFrame: true, stale: false });

    // After onStreamReset (new stream instance), onCaughtUp MUST NOT clear stale before a new frame paints.
    decoder.onStreamReset();
    decoder.onStatus("connecting");
    decoder.onStatus("live");
    decoder.onCaughtUp(3);
    expect(snapshots.at(-1)).toMatchObject({ status: "live", stale: true });

    decoder.dispose();
  });
});
