import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MediaCodec,
  MediaFrameFlags,
  MediaRecordType,
  decodeMediaRecord,
  encodeAckRecord,
  encodeControlRecord,
  encodeKeyReqRecord,
  type MediaRecord,
} from "@opensteer/media";
import type { BrowserSurfaceId } from "@opensteer/protocol/browser";
import type {
  BrowserPage,
  CdpSession,
  PageMediaConfig,
  PageMediaStartRequest,
} from "../browser/backend.js";
import type { SurfaceBinding } from "../browser/surface-ledger.js";
import { TabStream, type TabStreamDiagnostic } from "./tab-stream.js";

/** A producer that asks nothing of the page, as one that already delivered its picture. */
const quiet = { nudge: () => undefined, pushStill: () => undefined };

/** The smallest JPEG whose SOF0 says its raster size. */
function jpegOf(width: number, height: number): Buffer {
  return Buffer.from([
    0xff,
    0xd8, // SOI
    0xff,
    0xc0, // SOF0
    0x00,
    0x0b, // length = 11
    0x08, // precision
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x01,
    0x01,
    0x11,
    0x00,
    0xff,
    0xd9, // EOI
  ]);
}

describe("TabStream", () => {
  it("starts native PageMediaPort, pushes synchronous geometry updates, and auto-recovers with bumped epoch", async () => {
    const starts: PageMediaStartRequest[] = [];
    const updates: Array<{ epoch: number; config: PageMediaConfig }> = [];
    const listeners = new Set<() => void>();
    let geometryRevision = 1;
    let width = 1280;

    const page = {
      capture: {
        read: () => ({ width, height: 800, revision: geometryRevision, rasterScale: 2 }),
        subscribe: (fn: () => void) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      },
      media: {
        start: async (req: PageMediaStartRequest) => {
          starts.push(req);
          req.onPicture(false);
          return {
            ...quiet,
            updateConfig: (epoch: number, config: PageMediaConfig) => {
              updates.push({ epoch, config });
            },
            close: async () => undefined,
          };
        },
      },
    } as unknown as BrowserPage;

    const binding = {
      page,
      surface: {
        id: "tab_1" as BrowserSurfaceId,
        get geometryRevision() {
          return geometryRevision;
        },
      },
    } as unknown as SurfaceBinding;

    const stream = new TabStream({
      stream: 5,
      surfaceId: "tab_1" as BrowserSurfaceId,
      readBinding: () => binding,
      readViewport: () => ({ width: 1280, height: 800 }),
      subscribeLedger: () => () => undefined,
      retryBaseMs: 20,
      retryMaxMs: 50,
    });

    stream.start({ maxLongSide: 2560, maxBitrateBps: 4_000_000, maxFps: 60 });
    await vi.waitFor(() => {
      expect(stream.state).toBe("live");
    });
    expect(starts).toHaveLength(1);
    expect(starts[0]!.epoch).toBe(1);
    expect(starts[0]!.config.deviceScaleFactor).toBe(2);

    // Geometry change pushes synchronously with monotonic configSeq=1 (no restart!)
    geometryRevision = 2;
    width = 1440;
    for (const fn of listeners) fn();
    await vi.waitFor(() => {
      expect(updates).toHaveLength(1);
    });
    expect(starts).toHaveLength(1);
    expect(updates[0]!.epoch).toBe(1);
    expect(updates[0]!.config.geometryRevision).toBe(2);
    expect(updates[0]!.config.captureRevision).toBe(2);

    // Underlying capture crash auto-restarts with sessionGen=2
    starts[0]!.onEnded("encoder-crashed");
    expect(stream.state).toBe("failed");
    await vi.waitFor(() => {
      expect(stream.state).toBe("live");
    });
    expect(starts).toHaveLength(2);
    expect(starts[1]!.epoch).toBe(2);

    await stream.close();
    expect(stream.state).toBe("idle");
  });

  it("honors minGeneration and invokes onClosed when uplink closes", async () => {
    const starts: PageMediaStartRequest[] = [];
    let closedNotified = 0;
    const binding = {
      cdp: {} as CdpSession,
      page: {
        media: {
          start: async (req: PageMediaStartRequest) => {
            starts.push(req);
            return { ...quiet, updateConfig: () => undefined, close: async () => undefined };
          },
        },
      } as unknown as BrowserPage,
      surface: { id: "tab_gen" as BrowserSurfaceId, geometryRevision: 1 },
    } as unknown as SurfaceBinding;

    const stream = new TabStream({
      stream: 11,
      surfaceId: "tab_gen" as BrowserSurfaceId,
      minGeneration: 3,
      onClosed: () => {
        closedNotified += 1;
      },
      readBinding: () => binding,
      readViewport: () => ({ width: 1024, height: 768 }),
      subscribeLedger: () => () => undefined,
    });
    stream.start({ maxLongSide: 1920, maxBitrateBps: 2_000_000, maxFps: 30 });
    await vi.waitFor(() => {
      expect(stream.state).toBe("live");
    });
    expect(starts[0]?.epoch).toBe(3);
    expect(stream.sessionGeneration).toBe(3);

    starts[0]!.onEnded("uplink-closed");
    await vi.waitFor(() => {
      expect(stream.closed).toBe(true);
    });
    expect(closedNotified).toBe(1);
  });

  it("drives Linux CDP JPEG fallback with 40-byte records and ACK-gated backpressure", async () => {
    const sent: Uint8Array[] = [];
    const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let frameHandler: ((p: unknown) => void) | undefined;
    let controlHandler: ((raw: Uint8Array) => void) | undefined;

    const cdp = {
      on: (event: string, fn: (p: unknown) => void) => {
        if (event === "Page.screencastFrame") frameHandler = fn;
      },
      off: () => undefined,
      send: async (method: string, params?: Record<string, unknown>) => {
        cdpCalls.push({ method, ...(params ? { params } : {}) });
        return {};
      },
    } as unknown as CdpSession;

    const binding = {
      cdp,
      page: {} as BrowserPage,
      surface: {
        id: "tab_linux" as BrowserSurfaceId,
        geometryRevision: 3,
      },
    } as unknown as SurfaceBinding;

    const stream = new TabStream({
      stream: 9,
      surfaceId: "tab_linux" as BrowserSurfaceId,
      readBinding: () => binding,
      readViewport: () => ({ width: 1024, height: 768 }),
      subscribeLedger: () => () => undefined,
      sink: {
        sendRecord: (r) => sent.push(r),
        registerControl: (_s, cb) => {
          controlHandler = cb;
          return () => {
            controlHandler = undefined;
          };
        },
      },
    });

    stream.start({ maxLongSide: 1920, maxBitrateBps: 2_000_000, maxFps: 30 });
    await vi.waitFor(() => {
      expect(stream.state).toBe("live");
    });
    expect(cdpCalls[0]?.method).toBe("Page.startScreencast");

    // Emit CDP frame -> CONFIG + JPEG FRAME emitted, NO screencastFrameAck until Host ACKs!
    frameHandler?.({
      data: Buffer.from([0xff, 0xd8, 0xaa, 0xff, 0xd9]).toString("base64"),
      sessionId: 77,
      metadata: { deviceWidth: 1024, deviceHeight: 768 },
    });

    const records = sent.map((b) => decodeMediaRecord(b));
    expect(records.map((r) => r.type)).toEqual([
      MediaRecordType.OPEN,
      MediaRecordType.CONFIG,
      MediaRecordType.FRAME,
    ]);
    const frameRec = records[2]!;
    expect(frameRec.type).toBe(MediaRecordType.FRAME);
    if (frameRec.type !== MediaRecordType.FRAME) throw new Error("expected FRAME");
    expect(frameRec.header.codec).toBe(MediaCodec.JPEG);
    expect(cdpCalls.some((c) => c.method === "Page.screencastFrameAck")).toBe(false);

    // Host sends ACK for the frame's wire epoch -> unlocks CDP Page.screencastFrameAck(77)
    controlHandler?.(encodeAckRecord(9, frameRec.header.epoch, 1));
    await vi.waitFor(() => {
      expect(cdpCalls).toContainEqual({
        method: "Page.screencastFrameAck",
        params: { sessionId: 77 },
      });
    });

    await stream.close();
    expect(cdpCalls.some((c) => c.method === "Page.stopScreencast")).toBe(true);
  });

  it("P0-1 & P1-7: holds last CONFIG while capture is null and terminates on unknown-stream", async () => {
    const surfaceId = "srf_p01" as BrowserSurfaceId;
    const captureListeners = new Set<() => void>();
    let captureState: {
      width: number;
      height: number;
      rasterScale: number;
      revision: number;
    } | null = { width: 800, height: 600, rasterScale: 2, revision: 1 };
    const configUpdates: Array<{ epoch: number; captureRevision?: number }> = [];
    let endCallback: ((reason: string) => void) | null = null;

    const binding = {
      surface: { id: surfaceId, geometryRevision: 1 },
      cdp: {},
      page: {
        capture: {
          read: () => captureState,
          subscribe: (listener: () => void) => {
            captureListeners.add(listener);
            return () => captureListeners.delete(listener);
          },
        },
        media: {
          start: async (req: PageMediaStartRequest) => {
            endCallback = req.onEnded;
            req.onPicture(false);
            return {
              ...quiet,
              updateConfig: (epoch: number, cfg: PageMediaConfig) => {
                configUpdates.push({
                  epoch,
                  ...(cfg.captureRevision !== undefined
                    ? { captureRevision: cfg.captureRevision }
                    : {}),
                });
              },
              close: async () => undefined,
            };
          },
        },
      },
    } as unknown as SurfaceBinding;

    const stream = new TabStream({
      stream: 7,
      surfaceId,
      readBinding: () => binding,
      readViewport: () => ({ width: 800, height: 600 }),
      subscribeLedger: () => () => undefined,
    });
    stream.start({ maxLongSide: 1920, maxBitrateBps: 2_500_000, maxFps: 60 });
    await vi.waitFor(() => expect(stream.state).toBe("live"));

    // P0-1: Transient capture === null during navigation holds last CONFIG.
    captureState = null;
    for (const l of captureListeners) l();
    await Promise.resolve();
    expect(configUpdates).toHaveLength(0);

    // Settled capture emits one clean CONFIG update with the new revision.
    captureState = { width: 800, height: 600, rasterScale: 2, revision: 2 };
    for (const l of captureListeners) l();
    await vi.waitFor(() => expect(configUpdates).toHaveLength(1));
    expect(configUpdates[0]?.captureRevision).toBe(2);

    // P1-7: unknown-stream closes TabStream terminally (no retry loop).
    (endCallback as ((reason: string) => void) | null)?.("unknown-stream");
    await vi.waitFor(() => expect(stream.closed).toBe(true));
  });

  it("P2-2: handles early onEnded before media.start resolves and skips post-start updateConfig when capture is null", async () => {
    const surfaceId = "srf_p22" as BrowserSurfaceId;
    let captureState: {
      width: number;
      height: number;
      rasterScale: number;
      revision: number;
    } | null = { width: 1000, height: 700, rasterScale: 2, revision: 1 };
    const updates: PageMediaConfig[] = [];
    let attempt = 0;
    let closedEarlySession = 0;

    const binding = {
      surface: { id: surfaceId, geometryRevision: 1 },
      cdp: {},
      page: {
        capture: {
          read: () => captureState,
          subscribe: () => () => undefined,
        },
        media: {
          start: async (req: PageMediaStartRequest) => {
            attempt += 1;
            if (attempt === 1) {
              // Fires onEnded synchronously before start() resolves!
              req.onEnded("encoder-crashed-early");
              return {
                ...quiet,
                updateConfig: () => undefined,
                close: async () => {
                  closedEarlySession += 1;
                },
              };
            }
            // During attempt 2 start(), capture becomes null (transient navigation fence).
            captureState = null;
            req.onPicture(false);
            return {
              ...quiet,
              updateConfig: (_epoch: number, cfg: PageMediaConfig) => {
                updates.push(cfg);
              },
              close: async () => undefined,
            };
          },
        },
      },
    } as unknown as SurfaceBinding;

    const stream = new TabStream({
      stream: 12,
      surfaceId,
      readBinding: () => binding,
      readViewport: () => ({ width: 1000, height: 700 }),
      subscribeLedger: () => () => undefined,
      retryBaseMs: 10,
      retryMaxMs: 20,
    });

    stream.start({ maxLongSide: 1920, maxBitrateBps: 2_500_000, maxFps: 60 });
    // Attempt 1's early onEnded must close the dead session and schedule retry -> attempt 2 goes live!
    await vi.waitFor(() => expect(stream.state).toBe("live"));
    expect(attempt).toBe(2);
    expect(closedEarlySession).toBe(1);
    // Because capture was null when attempt 2 resolved, no unsettled CONFIG stripped crop/captureRevision.
    expect(updates).toHaveLength(0);

    await stream.close();
  });

  it("uses actual JPEG SOF dimensions instead of CSS/device dimensions when screencast downscales", async () => {
    const sent: Uint8Array[] = [];
    let frameHandler: ((p: unknown) => void) | undefined;

    const cdp = {
      on: (event: string, fn: (p: unknown) => void) => {
        if (event === "Page.screencastFrame") frameHandler = fn;
      },
      off: () => undefined,
      send: async () => ({}),
    } as unknown as CdpSession;

    const binding = {
      cdp,
      page: {} as BrowserPage,
      surface: { id: "tab_jpeg_scale" as BrowserSurfaceId, geometryRevision: 1 },
    } as unknown as SurfaceBinding;

    const stream = new TabStream({
      stream: 15,
      surfaceId: "tab_jpeg_scale" as BrowserSurfaceId,
      readBinding: () => binding,
      readViewport: () => ({ width: 1280, height: 800 }),
      subscribeLedger: () => () => undefined,
      sink: { sendRecord: (r) => sent.push(r) },
    });

    stream.start({ maxLongSide: 640, maxBitrateBps: 2_000_000, maxFps: 30 });
    await vi.waitFor(() => expect(stream.state).toBe("live"));

    // Chromium sends a 640x400 JPEG while metadata still reports full 1280x800 page dimensions.
    frameHandler?.({
      data: jpegOf(640, 400).toString("base64"),
      sessionId: 1,
      metadata: { deviceWidth: 1280, deviceHeight: 800 },
    });

    const firstRecords = sent.map((b) => decodeMediaRecord(b));
    const cfg1 = firstRecords.find((r) => r.type === MediaRecordType.CONFIG);
    const frame1 = firstRecords.find((r) => r.type === MediaRecordType.FRAME);
    expect(cfg1?.type === MediaRecordType.CONFIG && cfg1.body.captureWidth).toBe(640);
    expect(cfg1?.type === MediaRecordType.CONFIG && cfg1.body.captureHeight).toBe(400);
    expect(frame1?.type === MediaRecordType.FRAME && frame1.header.width).toBe(640);
    expect(frame1?.type === MediaRecordType.FRAME && frame1.header.height).toBe(400);

    // Subsequent downscale to 320x200 bumps epoch and re-emits CONFIG with the new raster size.
    const countBefore = sent.length;
    frameHandler?.({
      data: jpegOf(320, 200).toString("base64"),
      sessionId: 2,
      metadata: { deviceWidth: 1280, deviceHeight: 800 },
    });
    const nextRecords = sent.slice(countBefore).map((b) => decodeMediaRecord(b));
    expect(nextRecords.map((r) => r.type)).toEqual([MediaRecordType.CONFIG, MediaRecordType.FRAME]);
    const cfg2 = nextRecords[0]!;
    const frame2 = nextRecords[1]!;
    expect(cfg2.type === MediaRecordType.CONFIG && cfg2.body.captureWidth).toBe(320);
    expect(cfg2.type === MediaRecordType.CONFIG && cfg2.body.captureHeight).toBe(200);
    expect(frame2.type === MediaRecordType.FRAME && frame2.header.width).toBe(320);
    expect(frame2.type === MediaRecordType.FRAME && frame2.header.height).toBe(200);
    if (frame1?.type === MediaRecordType.FRAME && frame2.type === MediaRecordType.FRAME) {
      expect(frame2.header.epoch).toBeGreaterThan(frame1.header.epoch);
    }

    await stream.close();
  });

  it("closes CDP driver, removes listeners, and releases rendering on rejected start() and onEnded retry", async () => {
    const frameListeners = new Set<(p: unknown) => void>();
    const controlListeners = new Set<(raw: Uint8Array) => void>();
    let activeRenderHolds = 0;
    let driverStarts = 0;
    let startAttempts = 0;
    let stopScreencastCalls = 0;
    let failNextAck = false;

    const cdp = {
      retainRendering: () => {
        driverStarts += 1;
        activeRenderHolds += 1;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          activeRenderHolds -= 1;
        };
      },
      on: (event: string, fn: (p: unknown) => void) => {
        if (event === "Page.screencastFrame") frameListeners.add(fn);
      },
      off: (event: string, fn: (p: unknown) => void) => {
        if (event === "Page.screencastFrame") frameListeners.delete(fn);
      },
      send: async (method: string) => {
        if (method === "Page.startScreencast") {
          startAttempts += 1;
          if (startAttempts === 1) throw new Error("screencast-start-failed");
        }
        if (method === "Page.stopScreencast") {
          stopScreencastCalls += 1;
        }
        if (method === "Page.screencastFrameAck" && failNextAck) {
          failNextAck = false;
          throw new Error("ack-failed");
        }
        return {};
      },
    } as unknown as CdpSession;

    const binding = {
      cdp,
      page: {} as BrowserPage,
      surface: { id: "tab_cdp_cleanup" as BrowserSurfaceId, geometryRevision: 1 },
    } as unknown as SurfaceBinding;

    const stream = new TabStream({
      stream: 16,
      surfaceId: "tab_cdp_cleanup" as BrowserSurfaceId,
      readBinding: () => binding,
      readViewport: () => ({ width: 800, height: 600 }),
      subscribeLedger: () => () => undefined,
      retryBaseMs: 10,
      retryMaxMs: 20,
      sink: {
        sendRecord: () => undefined,
        registerControl: (_s, cb) => {
          controlListeners.add(cb);
          return () => {
            controlListeners.delete(cb);
          };
        },
      },
    });

    stream.start({ maxLongSide: 1280, maxBitrateBps: 2_000_000, maxFps: 30 });
    // Attempt 1 rejects startScreencast -> must clean up listener + render hold before attempt 2 goes live!
    await vi.waitFor(() => expect(stream.state).toBe("live"));
    expect(driverStarts).toBe(2);
    expect(frameListeners.size).toBe(1);
    expect(controlListeners.size).toBe(1);
    expect(activeRenderHolds).toBe(1);

    // Trigger onEnded via failed CDP screencastFrameAck -> old driver must close cleanly before retry attempt 3!
    failNextAck = true;
    const listenerBefore = [...frameListeners][0]!;
    listenerBefore({
      data: Buffer.from([0xff, 0xd8, 0xaa, 0xff, 0xd9]).toString("base64"),
      sessionId: 42,
      metadata: { deviceWidth: 800, deviceHeight: 600 },
    });
    const controlBefore = [...controlListeners][0]!;
    controlBefore(encodeAckRecord(16, (2 << 16) | 1, 1));

    await vi.waitFor(() => expect(driverStarts).toBe(3));
    await vi.waitFor(() => expect(stream.state).toBe("live"));
    expect(frameListeners.has(listenerBefore)).toBe(false);
    expect(frameListeners.size).toBe(1);
    expect(controlListeners.size).toBe(1);
    expect(activeRenderHolds).toBe(1);
    expect(stopScreencastCalls).toBeGreaterThanOrEqual(2);

    // Host CLOSE(unknown-stream) closes both the active driver and TabStream with zero leaked holds/listeners.
    const controlCurrent = [...controlListeners][0]!;
    controlCurrent(
      encodeControlRecord({
        type: MediaRecordType.CLOSE,
        stream: 16,
        body: { reason: "unknown-stream" },
      }),
    );
    await vi.waitFor(() => expect(stream.closed).toBe(true));
    expect(frameListeners.size).toBe(0);
    expect(controlListeners.size).toBe(0);
    expect(activeRenderHolds).toBe(0);
  });
});

describe("TabStream picture ladder", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const surfaceId = "tab_ladder" as BrowserSurfaceId;
  const still = jpegOf(800, 600);

  /** A native producer that delivers nothing until the test says so. */
  function native(options: { capture?: () => unknown } = {}) {
    let viewport = { width: 1200, height: 900 };
    let dialog = false;
    const ledgerListeners = new Set<() => void>();
    const starts: PageMediaStartRequest[] = [];
    const sessions: Array<{
      nudge: ReturnType<typeof vi.fn>;
      pushStill: ReturnType<typeof vi.fn>;
      updateConfig: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
    }> = [];
    const captureViewport = vi.fn(async (_request: unknown, _signal?: AbortSignal) => ({
      data: still.toString("base64"),
    }));
    const page = {
      ...(options.capture ? { capture: { read: options.capture, subscribe: () => () => {} } } : {}),
      captureViewport,
      media: {
        readPageScale: () => 1.5,
        start: async (request: PageMediaStartRequest) => {
          starts.push(request);
          const session = {
            nudge: vi.fn(),
            pushStill: vi.fn(),
            updateConfig: vi.fn(),
            close: vi.fn(async () => undefined),
          };
          sessions.push(session);
          return session;
        },
      },
    } as unknown as BrowserPage;
    const binding = {
      page,
      surface: { id: surfaceId, geometryRevision: 1 },
    } as unknown as SurfaceBinding;
    const stream = new TabStream({
      stream: 3,
      surfaceId,
      readBinding: () => binding,
      readViewport: () => viewport,
      subscribeLedger: (listener) => {
        ledgerListeners.add(listener);
        return () => ledgerListeners.delete(listener);
      },
      dialogOpen: () => dialog,
      retryBaseMs: 100,
      retryMaxMs: 100,
    });
    const resize = (width: number, height: number) => {
      viewport = { width, height };
      for (const listener of ledgerListeners) listener();
    };
    const setDialog = (open: boolean) => {
      dialog = open;
      for (const listener of ledgerListeners) listener();
    };
    return { stream, starts, sessions, captureViewport, resize, setDialog };
  }

  it("owes a picture at start and escalates: paint at 0 and 150 ms, stills from 400 ms, restart at 3 s", async () => {
    vi.useFakeTimers();
    const { stream, starts, sessions, captureViewport } = native();
    stream.start({ maxLongSide: 1920, maxBitrateBps: 2_000_000, maxFps: 30 });
    await vi.advanceTimersByTimeAsync(0);
    expect(stream.state).toBe("live");
    const session = sessions[0]!;
    expect(session.nudge).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(149);
    expect(session.nudge).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.nudge).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(249);
    expect(captureViewport).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    // The still is taken with the page's own layout and page scale, which never changes the page.
    expect(captureViewport).toHaveBeenCalledWith(
      { format: "jpeg", quality: 80, layout: { width: 1200, height: 900 }, pageScale: 1.5 },
      expect.any(AbortSignal),
    );
    expect(session.pushStill).toHaveBeenCalledTimes(1);
    expect(Buffer.from(session.pushStill.mock.calls[0]![0] as Uint8Array)).toEqual(still);

    await vi.advanceTimersByTimeAsync(600);
    expect(session.pushStill).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(session.pushStill).toHaveBeenCalledTimes(3);
    expect(session.close).not.toHaveBeenCalled();

    // 3 s: no picture. The session ends and the stream starts another after its backoff.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(session.close).toHaveBeenCalledTimes(1);
    expect(stream.state).toBe("failed");
    await vi.advanceTimersByTimeAsync(100);
    expect(starts).toHaveLength(2);
    expect(starts[1]!.epoch).toBeGreaterThan(starts[0]!.epoch);
    expect(sessions[1]!.nudge).toHaveBeenCalledTimes(1);
    await stream.close();
  });

  it("stops escalating once a picture is delivered, and starts again when one is owed", async () => {
    vi.useFakeTimers();
    const { stream, starts, sessions, captureViewport } = native();
    stream.start({ maxLongSide: 1920, maxBitrateBps: 2_000_000, maxFps: 30 });
    await vi.advanceTimersByTimeAsync(100);
    const session = sessions[0]!;
    starts[0]!.onPicture(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(session.nudge).toHaveBeenCalledTimes(1);
    expect(captureViewport).not.toHaveBeenCalled();
    expect(session.close).not.toHaveBeenCalled();

    // A geometry change outdated the kept picture, or a keyframe was asked for without one.
    starts[0]!.onPicture(true);
    expect(session.nudge).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(400);
    expect(session.nudge).toHaveBeenCalledTimes(3);
    expect(session.pushStill).toHaveBeenCalledTimes(1);
    starts[0]!.onPicture(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(session.pushStill).toHaveBeenCalledTimes(1);
    expect(starts).toHaveLength(1);
    await stream.close();
  });

  it("keeps its escalation when the picture is reported owed again while it is owed", async () => {
    vi.useFakeTimers();
    const { stream, starts, sessions, captureViewport } = native();
    stream.start({ maxLongSide: 1920, maxBitrateBps: 2_000_000, maxFps: 30 });
    await vi.advanceTimersByTimeAsync(300);
    expect(sessions[0]!.nudge).toHaveBeenCalledTimes(2);
    // A keyframe request on a runner reconnect or a viewer's join, with nothing usable kept.
    starts[0]!.onPicture(true);
    expect(sessions[0]!.nudge).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(100);
    expect(captureViewport).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_599);
    expect(sessions[0]!.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(sessions[0]!.close).toHaveBeenCalledTimes(1);
    await stream.close();
  });

  it("takes a still again after one fails, and never pushes one that arrives after the picture", async () => {
    vi.useFakeTimers();
    const { stream, starts, sessions, captureViewport } = native();
    captureViewport.mockRejectedValueOnce(new Error("The page has no picture yet."));
    stream.start({ maxLongSide: 1920, maxBitrateBps: 2_000_000, maxFps: 30 });
    await vi.advanceTimersByTimeAsync(400);
    expect(captureViewport).toHaveBeenCalledTimes(1);
    expect(sessions[0]!.pushStill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(600);
    expect(captureViewport).toHaveBeenCalledTimes(2);
    expect(sessions[0]!.pushStill).toHaveBeenCalledTimes(1);

    // A still that is still being taken when the picture arrives is dropped.
    const slow = Promise.withResolvers<{ data: string }>();
    captureViewport.mockReturnValueOnce(slow.promise);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(captureViewport).toHaveBeenCalledTimes(3);
    const signal = captureViewport.mock.calls[2]![1] as AbortSignal;
    starts[0]!.onPicture(false);
    expect(signal.aborted).toBe(true);
    slow.resolve({ data: still.toString("base64") });
    await vi.advanceTimersByTimeAsync(0);
    expect(sessions[0]!.pushStill).toHaveBeenCalledTimes(1);
    await stream.close();
  });

  it("never pushes a still taken across a resize, which the producer would stamp with the new size", async () => {
    vi.useFakeTimers();
    const { stream, sessions, captureViewport, resize } = native();
    stream.start({ maxLongSide: 1920, maxBitrateBps: 2_000_000, maxFps: 30 });
    const slow = Promise.withResolvers<{ data: string }>();
    captureViewport.mockReturnValueOnce(slow.promise);
    await vi.advanceTimersByTimeAsync(400);
    expect(captureViewport).toHaveBeenCalledTimes(1);
    const session = sessions[0]!;
    // The window resizes while the still is taken: the producer takes the new config.
    resize(1000, 700);
    await vi.advanceTimersByTimeAsync(0);
    expect(session.updateConfig).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ viewportWidth: 1000, viewportHeight: 700 }),
    );
    slow.resolve({ data: still.toString("base64") });
    await vi.advanceTimersByTimeAsync(0);
    expect(session.pushStill).not.toHaveBeenCalled();
    // The next step takes a still of the page as it is now.
    await vi.advanceTimersByTimeAsync(600);
    expect(captureViewport).toHaveBeenCalledTimes(2);
    expect(captureViewport.mock.calls[1]![0]).toMatchObject({
      layout: { width: 1000, height: 700 },
    });
    expect(session.pushStill).toHaveBeenCalledTimes(1);
    await stream.close();
  });

  it("holds its escalation while a dialog is open on the page, and starts it afresh once it closes", async () => {
    vi.useFakeTimers();
    // Under a dialog Chromium holds the page's geometry, so it has no capture region to show.
    const { stream, starts, sessions, setDialog } = native({ capture: () => null });
    stream.start({ maxLongSide: 1920, maxBitrateBps: 2_000_000, maxFps: 30 });
    await vi.advanceTimersByTimeAsync(100);
    const session = sessions[0]!;
    expect(session.nudge).toHaveBeenCalledTimes(1);
    setDialog(true);
    // Never ended for no picture, nor restarted, however long the person takes to answer.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(session.close).not.toHaveBeenCalled();
    expect(starts).toHaveLength(1);
    expect(session.nudge).toHaveBeenCalledTimes(1);

    // Answered: the picture is owed again from the start, with its full deadline.
    setDialog(false);
    expect(session.nudge).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(session.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(session.close).toHaveBeenCalledTimes(1);
    await stream.close();
  });

  it("asks a page without capture geometry to settle it instead of pushing a still", async () => {
    vi.useFakeTimers();
    const { stream, sessions, captureViewport } = native({ capture: () => null });
    stream.start({ maxLongSide: 1920, maxBitrateBps: 2_000_000, maxFps: 30 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(captureViewport).not.toHaveBeenCalled();
    // 0, 150, then each still step: 400, 1 000 and 2 000 ms.
    expect(sessions[0]!.nudge).toHaveBeenCalledTimes(5);
    await stream.close();
  });

  it("ignores picture reports from a session it has replaced", async () => {
    vi.useFakeTimers();
    const { stream, starts, sessions } = native();
    stream.start({ maxLongSide: 1920, maxBitrateBps: 2_000_000, maxFps: 30 });
    await vi.advanceTimersByTimeAsync(3_000);
    await vi.advanceTimersByTimeAsync(100);
    expect(starts).toHaveLength(2);
    starts[0]!.onPicture(false);
    await vi.advanceTimersByTimeAsync(150);
    expect(sessions[1]!.nudge).toHaveBeenCalledTimes(2);
    await stream.close();
  });
});

describe("TabStream CDP JPEG producer", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function cdpHarness() {
    const records: MediaRecord[] = [];
    const commands: string[] = [];
    let onFrame: ((p: unknown) => void) | undefined;
    let control: ((raw: Uint8Array) => void) | undefined;
    let ledger: (() => void) | undefined;
    let viewport = { width: 800, height: 600 };
    const captureViewport = vi.fn(async (_request: unknown, _signal?: AbortSignal) => ({
      data: jpegOf(800, 600).toString("base64"),
    }));
    const cdp = {
      on: (event: string, listener: (p: unknown) => void) => {
        if (event === "Page.screencastFrame") onFrame = listener;
      },
      off: () => undefined,
      send: async (method: string) => {
        commands.push(method);
        return {};
      },
    } as unknown as CdpSession;
    const binding = {
      cdp,
      page: { captureViewport } as unknown as BrowserPage,
      surface: { id: "tab_cdp" as BrowserSurfaceId, geometryRevision: 1 },
    } as unknown as SurfaceBinding;
    const stream = new TabStream({
      stream: 21,
      surfaceId: "tab_cdp" as BrowserSurfaceId,
      readBinding: () => binding,
      readViewport: () => viewport,
      subscribeLedger: (listener) => {
        ledger = listener;
        return () => undefined;
      },
      sink: {
        sendRecord: (raw) => records.push(decodeMediaRecord(raw)),
        registerControl: (_stream, listener) => {
          control = listener;
          return () => undefined;
        },
      },
    });
    return {
      stream,
      records,
      commands,
      captureViewport,
      frame: (jpeg: Buffer, sessionId = 1, metadata: Record<string, unknown> = {}) =>
        onFrame?.({ data: jpeg.toString("base64"), sessionId, metadata }),
      keyRequest: (epoch = 0x1_0001) => control?.(encodeKeyReqRecord(21, epoch)),
      resize: (width: number, height: number) => {
        viewport = { width, height };
        ledger?.();
      },
      /** A navigation at the same size: only the geometry revision moves. */
      navigate: () => {
        (binding.surface as { geometryRevision: number }).geometryRevision += 1;
        ledger?.();
      },
    };
  }

  const frames = (records: MediaRecord[]) =>
    records.flatMap((record) => (record.type === MediaRecordType.FRAME ? [record] : []));

  it("re-sends its last JPEG at once as a keyframe when one is asked for", async () => {
    vi.useFakeTimers();
    const cdp = cdpHarness();
    cdp.stream.start({ maxLongSide: 1920, maxBitrateBps: 2_000_000, maxFps: 30 });
    await vi.advanceTimersByTimeAsync(0);
    expect(cdp.stream.state).toBe("live");
    cdp.frame(jpegOf(800, 600));
    expect(frames(cdp.records)).toHaveLength(1);

    cdp.keyRequest();
    const sent = frames(cdp.records);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.header.flags & MediaFrameFlags.KEY).toBe(MediaFrameFlags.KEY);
    expect(sent[1]!.header.epoch).toBe(sent[0]!.header.epoch);
    expect(sent[1]!.header.sequence).toBe(2);
    expect(Buffer.from(sent[1]!.payload)).toEqual(jpegOf(800, 600));
    // Delivered: nothing is owed, so nothing more is asked of the page or taken from it.
    const asked = cdp.commands.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(cdp.commands.slice(asked).filter((c) => c === "Page.startScreencast")).toEqual([]);
    expect(cdp.captureViewport).not.toHaveBeenCalled();
    await cdp.stream.close();
  });

  it("never sends a cast frame Chromium painted before one it already sent, and still frees the cast", async () => {
    vi.useFakeTimers();
    const cdp = cdpHarness();
    cdp.stream.start({ maxLongSide: 1920, maxBitrateBps: 2_000_000, maxFps: 30 });
    await vi.advanceTimersByTimeAsync(0);
    const painted = (mark: number) => Buffer.concat([jpegOf(800, 600), Buffer.from([mark])]);
    cdp.frame(painted(1), 1, { timestamp: 1_000.01 });
    cdp.frame(painted(3), 1, { timestamp: 1_000.03 });
    const acks = () => cdp.commands.filter((c) => c === "Page.screencastFrameAck").length;
    const acked = acks();
    // Chromium encodes frames in parallel: the paint before the newest one arrives last.
    cdp.frame(painted(2), 1, { timestamp: 1_000.02 });
    expect(frames(cdp.records).map((frame) => frame.payload.at(-1))).toEqual([1, 3]);
    expect(acks()).toBe(acked + 1);
    // The newest paint stays the picture a viewer that joins is sent.
    cdp.keyRequest();
    expect(frames(cdp.records).at(-1)!.payload.at(-1)).toBe(3);
    // A stamp a whole second behind is the clock moving back, not a late paint: it is current.
    cdp.frame(painted(4), 1, { timestamp: 998 });
    expect(frames(cdp.records).at(-1)!.payload.at(-1)).toBe(4);
    cdp.frame(painted(5), 1, { timestamp: 998.01 });
    expect(frames(cdp.records).at(-1)!.payload.at(-1)).toBe(5);
    await cdp.stream.close();
  });

  it("owes a picture after a resize, re-sends nothing stale, and sends the still as a JPEG keyframe", async () => {
    vi.useFakeTimers();
    const cdp = cdpHarness();
    cdp.stream.start({ maxLongSide: 1920, maxBitrateBps: 2_000_000, maxFps: 30 });
    await vi.advanceTimersByTimeAsync(0);
    cdp.frame(jpegOf(800, 600));
    const before = cdp.commands.filter((c) => c === "Page.startScreencast").length;

    cdp.resize(1000, 700);
    await vi.advanceTimersByTimeAsync(0);
    // The new size restarts the cast, and the ladder asks the page to paint.
    expect(cdp.commands.filter((c) => c === "Page.startScreencast").length).toBeGreaterThan(before);
    cdp.keyRequest();
    expect(frames(cdp.records)).toHaveLength(1);

    cdp.captureViewport.mockResolvedValue({ data: jpegOf(1000, 700).toString("base64") });
    await vi.advanceTimersByTimeAsync(400);
    expect(cdp.captureViewport).toHaveBeenCalledTimes(1);
    const sent = frames(cdp.records);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.header.flags & MediaFrameFlags.KEY).toBe(MediaFrameFlags.KEY);
    expect(sent[1]!.header.codec).toBe(MediaCodec.JPEG);
    expect(sent[1]!.header.width).toBe(1000);
    const config = cdp.records.findLast((record) => record.type === MediaRecordType.CONFIG);
    expect(config?.type === MediaRecordType.CONFIG && config.body.viewportWidth).toBe(1000);
    expect(config?.type === MediaRecordType.CONFIG && config.body.epoch).toBe(
      sent[1]!.header.epoch,
    );

    // The still is now the kept picture: a keyframe request re-sends it.
    cdp.keyRequest();
    expect(frames(cdp.records)).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(cdp.captureViewport).toHaveBeenCalledTimes(1);
    await cdp.stream.close();
  });

  it("never re-sends the previous document's picture after a same-size navigation", async () => {
    vi.useFakeTimers();
    const cdp = cdpHarness();
    cdp.stream.start({ maxLongSide: 1920, maxBitrateBps: 2_000_000, maxFps: 30 });
    await vi.advanceTimersByTimeAsync(0);
    cdp.frame(jpegOf(800, 600));
    expect(frames(cdp.records)).toHaveLength(1);

    cdp.navigate();
    await vi.advanceTimersByTimeAsync(0);
    // The kept picture is the previous document's: neither the new config nor a keyframe
    // request sends it under the new geometry revision.
    cdp.keyRequest();
    expect(frames(cdp.records)).toHaveLength(1);

    // The new document's first frame is the picture owed.
    cdp.frame(jpegOf(800, 600));
    const sent = frames(cdp.records);
    expect(sent).toHaveLength(2);
    const config = cdp.records.findLast((record) => record.type === MediaRecordType.CONFIG);
    expect(config?.type === MediaRecordType.CONFIG && config.body.geometryRevision).toBe(2);
    expect(config?.type === MediaRecordType.CONFIG && config.body.epoch).toBe(
      sent[1]!.header.epoch,
    );
    await cdp.stream.close();
  });

  it("keeps its escalation for keyframe requests while a picture is owed", async () => {
    vi.useFakeTimers();
    const cdp = cdpHarness();
    const casts = () => cdp.commands.filter((c) => c === "Page.startScreencast").length;
    cdp.stream.start({ maxLongSide: 1920, maxBitrateBps: 2_000_000, maxFps: 30 });
    await vi.advanceTimersByTimeAsync(300);
    const before = casts();
    // The runner's uplink reconnects while the first picture is still owed.
    cdp.keyRequest(0);
    await vi.advanceTimersByTimeAsync(99);
    expect(casts()).toBe(before);
    expect(cdp.captureViewport).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(cdp.captureViewport).toHaveBeenCalledTimes(1);
    // A viewer joins later: the still sent at 400 ms is kept and re-sent at once.
    cdp.keyRequest();
    expect(frames(cdp.records)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(cdp.captureViewport).toHaveBeenCalledTimes(1);
    await cdp.stream.close();
  });

  it("owes the first picture until the cast sends one, and asks for a still when it does not", async () => {
    vi.useFakeTimers();
    const cdp = cdpHarness();
    cdp.stream.start({ maxLongSide: 1920, maxBitrateBps: 2_000_000, maxFps: 30 });
    await vi.advanceTimersByTimeAsync(0);
    // Nothing kept yet: a keyframe request sends nothing.
    cdp.keyRequest();
    expect(frames(cdp.records)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(400);
    expect(frames(cdp.records)).toHaveLength(1);
    expect(cdp.records.map((record) => record.type)).toEqual([
      MediaRecordType.OPEN,
      MediaRecordType.CONFIG,
      MediaRecordType.FRAME,
    ]);
    await cdp.stream.close();
  });
});

describe("TabStream diagnostics", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const surfaceId = "tab_diag" as BrowserSurfaceId;

  function createFailingStream(options: {
    readonly failPlan: readonly (string | "live")[];
    readonly onDiagnostic: (diagnostic: TabStreamDiagnostic) => void;
    readonly retryBaseMs?: number;
    readonly retryMaxMs?: number;
  }) {
    let call = 0;
    const starts: PageMediaStartRequest[] = [];
    const page = {
      media: {
        start: async (request: PageMediaStartRequest) => {
          starts.push(request);
          const step = options.failPlan[call++] ?? "live";
          if (step !== "live") {
            throw new Error(step);
          }
          return {
            ...quiet,
            updateConfig: () => undefined,
            close: async () => undefined,
          };
        },
      },
    } as unknown as BrowserPage;
    const binding = {
      page,
      surface: { id: surfaceId, geometryRevision: 1 },
    } as unknown as SurfaceBinding;
    const stream = new TabStream({
      stream: 42,
      surfaceId,
      readBinding: () => binding,
      readViewport: () => ({ width: 1280, height: 800 }),
      subscribeLedger: () => () => undefined,
      retryBaseMs: options.retryBaseMs ?? 100,
      retryMaxMs: options.retryMaxMs ?? 1_000,
      onDiagnostic: options.onDiagnostic,
    });
    return { stream, starts };
  }

  it("emits first failure with exact reason, attempt, and delayMs", async () => {
    vi.useFakeTimers();
    const diagnostics: TabStreamDiagnostic[] = [];
    const { stream } = createFailingStream({
      failPlan: ["capture-source-missing", "live"],
      retryBaseMs: 250,
      retryMaxMs: 5_000,
      onDiagnostic: (d) => diagnostics.push(d),
    });

    stream.start({ maxLongSide: 1920, maxBitrateBps: 2_000_000, maxFps: 30 });
    await vi.advanceTimersByTimeAsync(0);

    expect(stream.state).toBe("failed");
    expect(diagnostics).toEqual([
      {
        event: "browser.stream.retry-scheduled",
        stream: 42,
        surfaceId,
        attempt: 1,
        delayMs: 250,
        reason: "capture-source-missing",
      },
    ]);

    await stream.close();
  });

  it("throttles identical failures to power-of-two attempts and emits immediately on reason change", async () => {
    vi.useFakeTimers();
    const diagnostics: TabStreamDiagnostic[] = [];
    // Attempts 1..8: identical "encoder-busy" on 1,2,3,4; changes to "gpu-lost" on 5; repeats "gpu-lost" on 6,7,8.
    const { stream } = createFailingStream({
      failPlan: [
        "encoder-busy", // attempt 1 -> emit (delay 100)
        "encoder-busy", // attempt 2 -> emit (pow2, delay 200)
        "encoder-busy", // attempt 3 -> suppressed (delay 400)
        "encoder-busy", // attempt 4 -> emit (pow2, delay 800)
        "gpu-lost", // attempt 5 -> emit (reason changed, delay 1000)
        "gpu-lost", // attempt 6 -> suppressed (delay 1000)
        "gpu-lost", // attempt 7 -> suppressed (delay 1000)
        "gpu-lost", // attempt 8 -> emit (pow2, delay 1000)
        "gpu-lost", // attempt 9 -> suppressed (delay 1000)
        "live",
      ],
      retryBaseMs: 100,
      retryMaxMs: 1_000,
      onDiagnostic: (d) => diagnostics.push(d),
    });

    stream.start({ maxLongSide: 1920, maxBitrateBps: 2_000_000, maxFps: 30 });
    // Advance past all 9 failure delays (100 + 200 + 400 + 800 + 5*1000 = 6500 ms).
    await vi.advanceTimersByTimeAsync(6_500);
    expect(stream.state).toBe("live");

    expect(diagnostics).toEqual([
      {
        event: "browser.stream.retry-scheduled",
        stream: 42,
        surfaceId,
        attempt: 1,
        delayMs: 100,
        reason: "encoder-busy",
      },
      {
        event: "browser.stream.retry-scheduled",
        stream: 42,
        surfaceId,
        attempt: 2,
        delayMs: 200,
        reason: "encoder-busy",
      },
      {
        event: "browser.stream.retry-scheduled",
        stream: 42,
        surfaceId,
        attempt: 4,
        delayMs: 800,
        reason: "encoder-busy",
      },
      {
        event: "browser.stream.retry-scheduled",
        stream: 42,
        surfaceId,
        attempt: 5,
        delayMs: 1_000,
        reason: "gpu-lost",
      },
      {
        event: "browser.stream.retry-scheduled",
        stream: 42,
        surfaceId,
        attempt: 8,
        delayMs: 1_000,
        reason: "gpu-lost",
      },
    ]);

    await stream.close();
  });

  it("emits recovered after picture delivery and resets attempt counter and reason for subsequent failures", async () => {
    vi.useFakeTimers();
    const diagnostics: TabStreamDiagnostic[] = [];
    const { stream, starts } = createFailingStream({
      failPlan: ["encoder-crashed", "encoder-crashed", "encoder-crashed", "live", "live"],
      retryBaseMs: 100,
      retryMaxMs: 1_000,
      onDiagnostic: (d) => diagnostics.push(d),
    });

    stream.start({ maxLongSide: 1920, maxBitrateBps: 2_000_000, maxFps: 30 });
    // Attempt 1 (100ms), attempt 2 (200ms), attempt 3 (400ms) -> 4th start goes live.
    await vi.advanceTimersByTimeAsync(700);
    expect(stream.state).toBe("live");
    expect(starts).toHaveLength(4);
    expect(diagnostics).toHaveLength(2); // attempts 1 and 2 (3 was throttled)

    // Delivering a picture emits recovered with afterAttempts: 3.
    starts[3]!.onPicture(false);
    // Repeated picture deliveries while healthy do not re-emit recovered.
    starts[3]!.onPicture(false);
    expect(diagnostics.at(-1)).toEqual({
      event: "browser.stream.recovered",
      stream: 42,
      surfaceId,
      afterAttempts: 3,
    });
    expect(diagnostics).toHaveLength(3);

    // A later failure with the same reason starts cleanly from attempt: 1 and base delay.
    starts[3]!.onEnded("encoder-crashed");
    expect(stream.state).toBe("failed");
    expect(diagnostics.at(-1)).toEqual({
      event: "browser.stream.retry-scheduled",
      stream: 42,
      surfaceId,
      attempt: 1,
      delayMs: 100,
      reason: "encoder-crashed",
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(stream.state).toBe("live");
    starts[4]!.onPicture(false);
    expect(diagnostics.at(-1)).toEqual({
      event: "browser.stream.recovered",
      stream: 42,
      surfaceId,
      afterAttempts: 1,
    });

    await stream.close();
  });

  it("isolates throwing diagnostic callbacks so reconciliation and recovery still succeed", async () => {
    vi.useFakeTimers();
    const seen: string[] = [];
    const { stream, starts } = createFailingStream({
      failPlan: ["transient-error", "live"],
      retryBaseMs: 50,
      retryMaxMs: 500,
      onDiagnostic: (d) => {
        seen.push(d.event);
        throw new Error("observer boom");
      },
    });

    stream.start({ maxLongSide: 1920, maxBitrateBps: 2_000_000, maxFps: 30 });
    await vi.advanceTimersByTimeAsync(0);
    expect(stream.state).toBe("failed");
    expect(seen).toEqual(["browser.stream.retry-scheduled"]);

    await vi.advanceTimersByTimeAsync(50);
    expect(stream.state).toBe("live");
    expect(() => starts[1]!.onPicture(false)).not.toThrow();
    expect(seen).toEqual(["browser.stream.retry-scheduled", "browser.stream.recovered"]);

    await stream.close();
  });
});
