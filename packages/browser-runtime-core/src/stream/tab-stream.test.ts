import { describe, expect, it, vi } from "vitest";
import {
  MediaCodec,
  MediaRecordType,
  decodeMediaRecord,
  encodeAckRecord,
  encodeControlRecord,
} from "@opensteer/media";
import type { BrowserSurfaceId } from "@opensteer/protocol/browser";
import type {
  BrowserPage,
  CdpSession,
  PageMediaConfig,
  PageMediaStartRequest,
} from "../browser/backend.js";
import type { SurfaceBinding } from "../browser/surface-ledger.js";
import { TabStream } from "./tab-stream.js";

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
          return {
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

    // resolvePoint fences accurately against live viewport + captureRevision without ScreencastController.
    expect(stream.resolvePoint("tab_1" as BrowserSurfaceId, 0.5, 0.5, 1280, 800, 2, 2)).toEqual({
      x: 720,
      y: 400,
    });
    expect(stream.resolvePoint("tab_1" as BrowserSurfaceId, 0.5, 0.5, 1280, 800, 1, 2)).toBeNull();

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
            return { updateConfig: () => undefined, close: async () => undefined };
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

  it("P0-1, P1-3 & P1-7: holds last CONFIG while capture is null, applies live readPageScale, and terminates on unknown-stream", async () => {
    const surfaceId = "srf_p01" as BrowserSurfaceId;
    const captureListeners = new Set<() => void>();
    let captureState: {
      width: number;
      height: number;
      rasterScale: number;
      revision: number;
    } | null = { width: 800, height: 600, rasterScale: 2, revision: 1 };
    let pageScale = 2;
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
          readPageScale: () => pageScale,
          start: async (req: PageMediaStartRequest) => {
            endCallback = req.onEnded;
            return {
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

    // P1-3: resolvePoint divides by live pageScale (2x pinch-zoom).
    expect(stream.resolvePoint(surfaceId, 0.5, 0.5, 800, 600, 1, 1)).toEqual({ x: 200, y: 150 });
    pageScale = 1;
    expect(stream.resolvePoint(surfaceId, 0.5, 0.5, 800, 600, 1, 1)).toEqual({ x: 400, y: 300 });

    // P0-1: Transient capture === null during navigation holds last CONFIG and blocks input.
    captureState = null;
    for (const l of captureListeners) l();
    await Promise.resolve();
    expect(configUpdates).toHaveLength(0);
    expect(stream.resolvePoint(surfaceId, 0.5, 0.5, 800, 600, 1, 1)).toBeNull();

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
                updateConfig: () => undefined,
                close: async () => {
                  closedEarlySession += 1;
                },
              };
            }
            // During attempt 2 start(), capture becomes null (transient navigation fence).
            captureState = null;
            return {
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
    const makeJpegWithSof0 = (width: number, height: number): Buffer =>
      Buffer.from([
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
      data: makeJpegWithSof0(640, 400).toString("base64"),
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
      data: makeJpegWithSof0(320, 200).toString("base64"),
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
    let startAttempts = 0;
    let stopScreencastCalls = 0;
    let failNextAck = false;

    const cdp = {
      retainRendering: () => {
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
    expect(startAttempts).toBe(2);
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

    await vi.waitFor(() => expect(startAttempts).toBe(3));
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
