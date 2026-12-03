// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import type { BrowserFrameStore, BrowserFrameView } from "@opensteer/client/host";
import { BrowserSurfaceIdSchema } from "@opensteer/protocol";
import { attachBrowserCanvas } from "./browser-presenter.js";

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});
it("reports a reconnected socket's replay of the already drawn picture as presented", async () => {
  const paints = new Map<number, FrameRequestCallback>();
  let requestId = 0;
  vi.stubGlobal("requestAnimationFrame", (paint: FrameRequestCallback) => {
    const id = ++requestId;
    paints.set(id, paint);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => paints.delete(id));
  const bitmap = { width: 800, height: 600, close: vi.fn() };
  const decode = vi.fn(async () => bitmap);
  vi.stubGlobal("createImageBitmap", decode);
  const draw = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: draw,
    clearRect: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  const canvas = document.createElement("canvas");
  document.body.append(canvas);
  const surfaceId = BrowserSurfaceIdSchema.parse("srf_00000000-0000-4000-8000-000000000001");
  let frame: BrowserFrameView = {
    data: new Uint8Array([0xff, 0xd8, 0xff]),
    header: {
      encoding: "jpeg",
      frameId: 1,
      surfaceId,
      geometryRevision: 1,
      watchToken: "first-socket",
      viewportWidth: 800,
      viewportHeight: 600,
      rasterWidth: 800,
      rasterHeight: 600,
    },
  };
  const listeners = new Set<() => void>();
  const source: BrowserFrameStore = {
    get: () => frame,
    subscribe: (_id, listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    accept: vi.fn(),
    claim: vi.fn(),
  };
  const presented = vi.fn();
  const detach = attachBrowserCanvas(source, "browser-a", surfaceId, canvas, presented);
  try {
    expect(source.claim).toHaveBeenCalledWith("browser-a", surfaceId, "first-socket");
    expect(source.accept).not.toHaveBeenCalled();
    for (let step = 0; step < 6; step++) await Promise.resolve();
    const due = [...paints.values()];
    paints.clear();
    for (const paint of due) paint(0);
    expect(presented).toHaveBeenLastCalledWith(frame);
    const replay = { ...frame, header: { ...frame.header, watchToken: "reconnected-socket" } };
    frame = replay;
    listeners.forEach((listener) => listener());
    expect(source.claim).toHaveBeenLastCalledWith("browser-a", surfaceId, "reconnected-socket");
    expect(presented).toHaveBeenCalledTimes(2);
    expect(presented).toHaveBeenLastCalledWith(replay);
    expect(decode).toHaveBeenCalledTimes(1);
    expect(draw).toHaveBeenCalledTimes(1);
    expect(source.accept).toHaveBeenLastCalledWith("browser-a", surfaceId, "reconnected-socket");
  } finally {
    detach();
    await Promise.resolve();
  }
});

it("leases the raster density each targeted pane displays and releases it on unmount", async () => {
  const paints = new Map<number, FrameRequestCallback>();
  let requestId = 0;
  vi.stubGlobal("requestAnimationFrame", (paint: FrameRequestCallback) => {
    const id = ++requestId;
    paints.set(id, paint);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => paints.delete(id));
  const paint = async () => {
    for (let step = 0; step < 6; step++) await Promise.resolve();
    const due = [...paints.values()];
    paints.clear();
    for (const callback of due) callback(0);
  };
  const resized = new Set<() => void>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      readonly #callback: () => void;
      constructor(callback: () => void) {
        this.#callback = callback;
      }
      observe() {
        resized.add(this.#callback);
      }
      disconnect() {
        resized.delete(this.#callback);
      }
    },
  );
  const ratioListeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", () => ({
    addEventListener: (_type: string, listener: () => void) => ratioListeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => ratioListeners.delete(listener),
  }));
  vi.stubGlobal("devicePixelRatio", 2);
  vi.stubGlobal("createImageBitmap", async () => ({
    width: frame.header.rasterWidth,
    height: frame.header.rasterHeight,
    close: vi.fn(),
  }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(),
    clearRect: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  const stage = document.createElement("div");
  const size = { width: 400, height: 300 };
  Object.defineProperty(stage, "clientWidth", { get: () => size.width });
  Object.defineProperty(stage, "clientHeight", { get: () => size.height });
  const canvas = document.createElement("canvas");
  stage.append(canvas);
  document.body.append(stage);
  const surfaceId = BrowserSurfaceIdSchema.parse("srf_00000000-0000-4000-8000-000000000002");
  let frame: BrowserFrameView = {
    data: new Uint8Array([0xff, 0xd8, 0xff]),
    header: {
      encoding: "jpeg",
      frameId: 1,
      surfaceId,
      geometryRevision: 1,
      viewportWidth: 800,
      viewportHeight: 600,
      rasterWidth: 1600,
      rasterHeight: 1200,
    },
  };
  const listeners = new Set<() => void>();
  const lease = { update: vi.fn(), release: vi.fn() };
  const source: BrowserFrameStore = {
    get: () => frame,
    subscribe: (_id, listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    rasterDemand: vi.fn(() => lease),
  };
  const detach = attachBrowserCanvas(source, "browser-b", surfaceId, canvas, vi.fn());
  expect(source.rasterDemand).toHaveBeenCalledWith("browser-b", surfaceId);
  // Unmeasured, the lease keeps asking for the densest raster.
  expect(lease.update).not.toHaveBeenCalled();
  await paint();
  // 400 CSS pixels at 2x show an 800 pixel wide page at density 1.
  expect(lease.update).toHaveBeenLastCalledWith(1);

  size.width = 600;
  size.height = 450;
  [...resized].forEach((callback) => callback());
  await paint();
  expect(lease.update).toHaveBeenLastCalledWith(1.5);

  vi.stubGlobal("devicePixelRatio", 1);
  [...ratioListeners].forEach((listener) => listener());
  expect(lease.update).toHaveBeenLastCalledWith(0.75);

  // A crop is measured against the region it shows, never enlarged past 1:1.
  frame = {
    ...frame,
    header: {
      ...frame.header,
      frameId: 2,
      capture: { width: 400, height: 300, revision: 1 },
      rasterWidth: 400,
      rasterHeight: 300,
    },
  };
  listeners.forEach((listener) => listener());
  await paint();
  expect(lease.update).toHaveBeenLastCalledWith(1);

  detach();
  await Promise.resolve();
  expect(lease.release).toHaveBeenCalledTimes(1);
  expect(resized.size).toBe(0);
  expect(ratioListeners.size).toBe(0);
});

it("retains drawn pixels through missing frames and same-surface session restore, clearing on authorization or target change", async () => {
  const paints = new Map<number, FrameRequestCallback>();
  let requestId = 0;
  vi.stubGlobal("requestAnimationFrame", (paint: FrameRequestCallback) => {
    const id = ++requestId;
    paints.set(id, paint);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => paints.delete(id));
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => ({ width: 800, height: 600, close: vi.fn() })),
  );
  const clear = vi.fn(),
    draw = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: draw,
    clearRect: clear,
  } as unknown as CanvasRenderingContext2D);
  const canvas = document.createElement("canvas");
  document.body.append(canvas);
  const surface = BrowserSurfaceIdSchema.parse("retained-tab");
  let frame: BrowserFrameView | null = {
    data: new Uint8Array([1]),
    header: {
      encoding: "jpeg",
      frameId: 1,
      surfaceId: surface,
      geometryRevision: 1,
      viewportWidth: 800,
      viewportHeight: 600,
      rasterWidth: 800,
      rasterHeight: 600,
    },
  };
  let authorization = 0;
  const listeners = new Set<() => void>();
  const source: BrowserFrameStore = {
    get: () => frame,
    invalidationKey: () => authorization,
    subscribe: (_session, listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  let detach = attachBrowserCanvas(source, "first", surface, canvas, () => {}, false, {
    preservePixels: true,
  });
  try {
    await vi.waitFor(() => expect(paints.size).toBe(1));
    for (const paint of paints.values()) paint(0);
    paints.clear();
    expect(draw).toHaveBeenCalledTimes(1);
    clear.mockClear();
    const width = canvas.width;
    frame = null;
    listeners.forEach((listener) => listener());
    expect(clear).not.toHaveBeenCalled();
    expect(canvas.width).toBe(width);
    detach();
    detach = attachBrowserCanvas(source, "restored", surface, canvas, () => {}, false, {
      preservePixels: true,
      active: false,
    });
    expect(clear).not.toHaveBeenCalled();
    expect(canvas.width).toBe(width);
    authorization++;
    listeners.forEach((listener) => listener());
    expect(clear).toHaveBeenCalledTimes(1);
  } finally {
    detach();
    await Promise.resolve();
  }
});

it("cannot draw an old authorization's pending decode after the new one uses the same geometry", async () => {
  const paints = new Map<number, FrameRequestCallback>();
  let requestId = 0;
  vi.stubGlobal("requestAnimationFrame", (paint: FrameRequestCallback) => {
    const id = ++requestId;
    paints.set(id, paint);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => paints.delete(id));
  const decoding = Promise.withResolvers<ImageBitmap>();
  const oldBitmap = { width: 800, height: 600, close: vi.fn() } as unknown as ImageBitmap;
  const nextBitmap = { width: 800, height: 600, close: vi.fn() } as unknown as ImageBitmap;
  const decode = vi.fn().mockReturnValueOnce(decoding.promise).mockResolvedValue(nextBitmap);
  vi.stubGlobal("createImageBitmap", decode);
  const draw = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: draw,
    clearRect: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  const canvas = document.createElement("canvas");
  document.body.append(canvas);
  const surfaceId = BrowserSurfaceIdSchema.parse("reauthorized-tab");
  const first: BrowserFrameView = {
    data: new Uint8Array([1]),
    header: {
      encoding: "jpeg",
      frameId: 1,
      surfaceId,
      geometryRevision: 1,
      viewportWidth: 800,
      viewportHeight: 600,
      rasterWidth: 800,
      rasterHeight: 600,
    },
  };
  let frame: BrowserFrameView | null = first,
    authorization = 0;
  const listeners = new Set<() => void>();
  const source: BrowserFrameStore = {
    get: () => frame,
    invalidationKey: () => authorization,
    subscribe: (_session, listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const detach = attachBrowserCanvas(source, "session", surfaceId, canvas, () => {}, false, {
    preservePixels: true,
  });
  try {
    await vi.waitFor(() => expect(decode).toHaveBeenCalledTimes(1));
    authorization++;
    frame = null;
    listeners.forEach((listener) => listener());
    frame = { ...first, data: new Uint8Array([2]) };
    listeners.forEach((listener) => listener());
    decoding.resolve(oldBitmap);
    await vi.waitFor(() => expect(paints.size).toBe(1));
    const due = [...paints.values()];
    paints.clear();
    for (const paint of due) paint(0);
    expect(draw.mock.calls.some(([bitmap]) => bitmap === oldBitmap)).toBe(false);
    expect(oldBitmap.close).toHaveBeenCalledTimes(1);
  } finally {
    decoding.resolve(oldBitmap);
    detach();
    await Promise.resolve();
  }
});

it("decodes H.264 via WebCodecs with Control winning single ownership over Watch, blocks stale JPEG via unified frameId gate, and falls back after 2 decode errors", async () => {
  const paints = new Map<number, FrameRequestCallback>();
  let requestId = 0;
  vi.stubGlobal("requestAnimationFrame", (paint: FrameRequestCallback) => {
    const id = ++requestId;
    paints.set(id, paint);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => paints.delete(id));

  const slowJpeg = Promise.withResolvers<ImageBitmap>();
  const jpegBitmap = { width: 800, height: 600, close: vi.fn() } as unknown as ImageBitmap;
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(() => slowJpeg.promise),
  );

  const decoders: Array<{
    output: (frame: VideoFrame) => void;
    error: (err: Error) => void;
    configured: unknown[];
    decoded: unknown[];
    state: string;
    closed: boolean;
  }> = [];
  vi.stubGlobal(
    "EncodedVideoChunk",
    class {
      readonly type: string;
      readonly timestamp: number;
      readonly data: BufferSource;
      constructor(init: { type: string; timestamp: number; data: BufferSource }) {
        this.type = init.type;
        this.timestamp = init.timestamp;
        this.data = init.data;
      }
    },
  );
  vi.stubGlobal(
    "VideoDecoder",
    class {
      state = "unconfigured";
      readonly #rec: (typeof decoders)[number];
      constructor(init: { output: (f: VideoFrame) => void; error: (e: Error) => void }) {
        this.#rec = {
          output: init.output,
          error: init.error,
          configured: [],
          decoded: [],
          state: "unconfigured",
          closed: false,
        };
        decoders.push(this.#rec);
      }
      configure(cfg: unknown) {
        this.state = "configured";
        this.#rec.state = "configured";
        this.#rec.configured.push(cfg);
      }
      decode(chunk: unknown) {
        this.#rec.decoded.push(chunk);
      }
      close() {
        this.state = "closed";
        this.#rec.state = "closed";
        this.#rec.closed = true;
      }
    },
  );

  const drawControl = vi.fn();
  const drawWatch = vi.fn();
  const controlCanvas = document.createElement("canvas");
  const watchCanvas = document.createElement("canvas");
  document.body.append(controlCanvas, watchCanvas);
  vi.spyOn(controlCanvas, "getContext").mockReturnValue({
    drawImage: drawControl,
    clearRect: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(watchCanvas, "getContext").mockReturnValue({
    drawImage: drawWatch,
    clearRect: vi.fn(),
  } as unknown as CanvasRenderingContext2D);

  const scope = {};
  const surfaceId = BrowserSurfaceIdSchema.parse("srf_00000000-0000-4000-8000-000000000077");
  let watchFrame: BrowserFrameView | null = null;
  let controlFrame: BrowserFrameView | null = null;
  const watchListeners = new Set<() => void>();
  const controlListeners = new Set<() => void>();
  const watchVideoListeners = new Set<(f: BrowserFrameView) => void>();
  const controlVideoListeners = new Set<(f: BrowserFrameView) => void>();

  const watchSource: BrowserFrameStore = {
    scope,
    mode: "watch",
    get: () => watchFrame,
    subscribe: (_s, l) => {
      watchListeners.add(l);
      return () => watchListeners.delete(l);
    },
    subscribeVideo: (_s, _t, l) => {
      watchVideoListeners.add(l);
      return () => watchVideoListeners.delete(l);
    },
    accept: vi.fn(),
    claim: vi.fn(),
    requestKeyframe: vi.fn(),
    fallbackVideoToJpeg: vi.fn(),
  };
  const controlSource: BrowserFrameStore = {
    scope,
    mode: "control",
    get: () => controlFrame,
    subscribe: (_s, l) => {
      controlListeners.add(l);
      return () => controlListeners.delete(l);
    },
    subscribeVideo: (_s, _t, l) => {
      controlVideoListeners.add(l);
      return () => controlVideoListeners.delete(l);
    },
    accept: vi.fn(),
    claim: vi.fn(),
    requestKeyframe: vi.fn(),
    fallbackVideoToJpeg: vi.fn(),
  };

  const detachWatch = attachBrowserCanvas(watchSource, "sess-1", surfaceId, watchCanvas, vi.fn());
  const detachControl = attachBrowserCanvas(
    controlSource,
    "sess-1",
    surfaceId,
    controlCanvas,
    vi.fn(),
  );
  try {
    // Control must win sole ownership of subscribeVideo over Watch.
    expect(controlVideoListeners.size).toBe(1);
    expect(watchVideoListeners.size).toBe(0);

    // Slow JPEG frameId 1 begins decoding first.
    controlFrame = {
      data: new Uint8Array([0xff, 0xd8, 0xff]),
      header: {
        encoding: "jpeg",
        frameId: 1,
        surfaceId,
        geometryRevision: 1,
        watchToken: "tok-jpeg-1",
        viewportWidth: 800,
        viewportHeight: 600,
        rasterWidth: 800,
        rasterHeight: 600,
      },
    };
    controlListeners.forEach((l) => l());
    await Promise.resolve();

    // H.264 IDR frameId 2 arrives and decodes immediately.
    const h264: BrowserFrameView = {
      data: new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65]),
      header: {
        encoding: "h264",
        codec: "avc1.640032",
        key: true,
        generation: 1,
        seq: 1,
        pts: 16_666,
        frameId: 2,
        surfaceId,
        geometryRevision: 1,
        watchToken: "tok-h264-2",
        viewportWidth: 800,
        viewportHeight: 600,
        rasterWidth: 800,
        rasterHeight: 600,
      },
    };
    controlFrame = h264;
    watchFrame = { ...h264, header: { ...h264.header, watchToken: "tok-watch-ignored" } };
    controlListeners.forEach((l) => l());
    watchListeners.forEach((l) => l());
    controlVideoListeners.forEach((l) => l(h264));

    // Non-owner Watch ACKed immediately; Control holds ACK until output fires.
    expect(watchSource.accept).toHaveBeenCalledWith("sess-1", surfaceId, "tok-watch-ignored");
    expect(controlSource.accept).not.toHaveBeenCalledWith("sess-1", surfaceId, "tok-h264-2");
    expect(decoders).toHaveLength(1);
    expect(decoders[0]!.decoded).toHaveLength(1);

    const decodedVideoFrame = { timestamp: 16_666, close: vi.fn() } as unknown as VideoFrame;
    decoders[0]!.output(decodedVideoFrame);
    expect(drawControl).toHaveBeenCalledTimes(1);
    expect(drawWatch).toHaveBeenCalledTimes(1);
    expect(decodedVideoFrame.close).toHaveBeenCalledTimes(1);
    expect(controlSource.accept).toHaveBeenCalledWith("sess-1", surfaceId, "tok-h264-2");

    // Slow JPEG frameId 1 finishes AFTER H.264 frameId 2: unified lastDrawnFrameId gate MUST drop it!
    slowJpeg.resolve(jpegBitmap);
    for (let i = 0; i < 6; i++) await Promise.resolve();
    for (const paint of Array.from(paints.values())) paint(0);
    paints.clear();
    expect(drawControl).toHaveBeenCalledTimes(1);
    expect(jpegBitmap.close).toHaveBeenCalledTimes(1);

    // 1st 2 s decoder stall: settles watchToken, resets decoder, requests keyframe (no fallback yet).
    vi.useFakeTimers();
    try {
      const h264Stall = {
        ...h264,
        header: {
          ...h264.header,
          frameId: 3,
          generation: 2,
          seq: 1,
          pts: 33_333,
          watchToken: "tok-h264-stall",
        },
      };
      controlVideoListeners.forEach((l) => l(h264Stall));
      expect(controlSource.accept).not.toHaveBeenCalledWith("sess-1", surfaceId, "tok-h264-stall");
      vi.advanceTimersByTime(2_000);
      expect(controlSource.accept).toHaveBeenCalledWith("sess-1", surfaceId, "tok-h264-stall");
      expect(decoders[0]!.closed).toBe(true);
      expect(controlSource.requestKeyframe).toHaveBeenCalledTimes(1);
      expect(controlSource.fallbackVideoToJpeg).not.toHaveBeenCalled();

      // 2nd consecutive failure (decode error after a stall) triggers sticky JPEG fallback instead of looping.
      const h264Retry = {
        ...h264,
        header: {
          ...h264.header,
          frameId: 4,
          generation: 3,
          seq: 1,
          pts: 50_000,
          watchToken: "tok-h264-4",
        },
      };
      controlVideoListeners.forEach((l) => l(h264Retry));
      decoders[1]!.error(new Error("decode fail 2"));
      expect(controlSource.fallbackVideoToJpeg).toHaveBeenCalledWith("sess-1", surfaceId);
    } finally {
      vi.useRealTimers();
    }
  } finally {
    detachControl();
    detachWatch();
    await Promise.resolve();
  }
});
