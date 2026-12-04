import fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { UserId } from "@opensteer/core";
import {
  MediaCodec,
  MediaFrameFlags,
  MediaPosterMime,
  MediaRecordType,
  decodeMediaRecord,
  encodeAckRecord,
  encodeControlRecord,
  encodeFrameRecord,
  encodeKeyReqRecord,
  encodePosterRecord,
  type MediaRecord,
} from "@opensteer/media";
import { MediaHub, mediaCloseCodes, targetKeyOf } from "./media-hub.js";
import { registerMediaRoutes } from "./media-routes.js";

const userA = "usr_00000000-0000-4000-8000-000000000001" as UserId;

function makeSocketReader(ws: WebSocket) {
  const queue: Uint8Array[] = [];
  const waiters: Array<(buf: Uint8Array) => void> = [];
  let closed: { code: number; reason: string } | null = null;
  const closeWaiters: Array<(info: { code: number; reason: string }) => void> = [];

  ws.on("message", (raw) => {
    const buf =
      raw instanceof Uint8Array
        ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        : new Uint8Array(Buffer.from(raw as ArrayBuffer));
    const waiter = waiters.shift();
    if (waiter) waiter(buf);
    else queue.push(buf);
  });
  ws.on("close", (code, reason) => {
    closed = { code, reason: reason.toString() };
    for (const w of closeWaiters.splice(0)) w(closed);
  });

  return {
    nextRaw(timeoutMs = 3_000, label = "media record"): Promise<Uint8Array> {
      const buffered = queue.shift();
      if (buffered) return Promise.resolve(buffered);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Timed out waiting for ${label}`)),
          timeoutMs,
        );
        waiters.push((buf) => {
          clearTimeout(timer);
          resolve(buf);
        });
      });
    },
    async nextRecord(timeoutMs = 3_000, label = "media record"): Promise<MediaRecord> {
      return decodeMediaRecord(await this.nextRaw(timeoutMs, label));
    },
    waitClose(timeoutMs = 3_000): Promise<{ code: number; reason: string }> {
      if (closed) return Promise.resolve(closed);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for socket close")),
          timeoutMs,
        );
        closeWaiters.push((info) => {
          clearTimeout(timer);
          resolve(info);
        });
      });
    },
  };
}

function connectWs(url: string, headers: Record<string, string> = {}): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

describe("MediaHub + registerMediaRoutes", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
  });

  async function createHarness(options?: {
    warmLingerMs?: number;
    maxWarmPerProducer?: number;
    tabState?: "live" | "asleep" | "starting";
  }) {
    let nowMs = 1_000;
    const starts: Array<{
      stream: number;
      sessionId: string;
      surfaceId: string;
      maxLongSide?: number;
      minGeneration?: number;
    }> = [];
    const stops: Array<{ stream: number; sessionId: string; surfaceId: string }> = [];
    const posters: Array<{ sessionId: string; surfaceId: string; bytes: number }> = [];
    const producerOutbound: MediaRecord[] = [];
    let tabState: "live" | "asleep" | "starting" = options?.tabState ?? "starting";

    const hub = new MediaHub({
      now: () => nowMs,
      warmLingerMs: options?.warmLingerMs ?? 20_000,
      maxWarmPerProducer: options?.maxWarmPerProducer ?? 4,
      verifyUplinkTicket: (ticket) =>
        ({
          runnerId: "runner-1",
          auxiliaryStreamId: "aux-1",
          deploymentId: "dep_00000000-0000-4000-8000-000000000001",
          epoch: 1,
          audience: "opensteer-media-uplink",
          type: "opensteer.media.uplink-ticket",
          issuedAt: "2026-01-01T00:00:00.000Z",
          expiresAt: "2099-01-01T00:00:00.000Z",
          nonce: `nonce-0000000000000000-${ticket}`,
        }) as never,
      authorizeViewer: async ({ sessionId, surfaceId }) => ({
        allowed: true,
        targetKey: targetKeyOf(sessionId, surfaceId),
        producerId: "runner-1",
        state: tabState,
        codecHint: MediaCodec.H264_ANNEX_B,
        documentId: "doc-1",
      }),
      startProducer: async (req) => {
        starts.push({
          stream: req.stream,
          sessionId: req.sessionId,
          surfaceId: req.surfaceId,
          maxLongSide: req.maxLongSide,
          ...(req.minGeneration !== undefined ? { minGeneration: req.minGeneration } : {}),
        });
      },
      stopProducer: async (req) => {
        stops.push({ stream: req.stream, sessionId: req.sessionId, surfaceId: req.surfaceId });
      },
      onPoster: (p) => {
        posters.push({
          sessionId: p.sessionId,
          surfaceId: p.surfaceId,
          bytes: p.payload.byteLength,
        });
      },
    });

    const detachProducer = hub.attachLocalProducer("runner-1", {
      send: (rec) => {
        producerOutbound.push(decodeMediaRecord(rec));
      },
      close: () => undefined,
    });

    const app = fastify();
    registerMediaRoutes(app, {
      hub,
      authenticator: {
        authenticateSession: async () => ({ id: "auth-1", user: { id: userA } }),
      },
    });
    const addr = await app.listen({ host: "127.0.0.1", port: 0 });
    const wsUrl = `${addr.replace("http://", "ws://")}/v1/media`;

    cleanups.push(async () => {
      detachProducer();
      await app.close();
    });

    return {
      hub,
      wsUrl,
      starts,
      stops,
      posters,
      producerOutbound,
      setTabState: (s: "live" | "asleep" | "starting") => {
        tabState = s;
      },
      advance: (ms: number) => {
        nowMs += ms;
      },
      ingest: (raw: Uint8Array) => hub.ingestProducerRecord("runner-1", raw),
    };
  }

  it("streams cold start, replays GOP on joiner, resumes delta on reconnect, and lingers warm", async () => {
    const h = await createHarness();
    const v1 = await connectWs(h.wsUrl);
    cleanups.push(() => v1.close());
    const r1 = makeSocketReader(v1);

    // 1. Viewer 1 subscribes to cold tab
    v1.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: { requestId: "req-1", sessionId: "bsn_1", surfaceId: "tab_1", mode: "control" },
      }),
    );

    const open1 = await r1.nextRecord();
    expect(open1.type).toBe(MediaRecordType.OPEN);
    if (open1.type !== MediaRecordType.OPEN) throw new Error("expected OPEN");
    const stream = open1.stream;
    expect(stream).toBeGreaterThan(0);

    const stateStart = await r1.nextRecord();
    expect(stateStart).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "starting", epoch: 0 },
    });
    expect(h.starts).toEqual([
      { stream, sessionId: "bsn_1", surfaceId: "tab_1", maxLongSide: 2560 },
    ]);

    // 2. Producer sends CONFIG + IDR(1) + P(2) + POSTER
    const cfg = encodeControlRecord({
      type: MediaRecordType.CONFIG,
      stream,
      body: {
        epoch: 1,
        codec: MediaCodec.H264_ANNEX_B,
        viewportWidth: 1280,
        viewportHeight: 800,
        captureWidth: 2560,
        captureHeight: 1600,
        deviceScaleFactor: 2,
        geometryRevision: 1,
      },
    });
    const f1 = encodeFrameRecord(
      {
        flags: MediaFrameFlags.KEY,
        codec: MediaCodec.H264_ANNEX_B,
        stream,
        epoch: 1,
        sequence: 1,
        keySequence: 1,
        ptsMicros: 1_000,
        width: 2560,
        height: 1600,
      },
      new Uint8Array([0, 0, 0, 1, 0x67, 0x64]),
    );
    const f2 = encodeFrameRecord(
      {
        flags: MediaFrameFlags.NONE,
        codec: MediaCodec.H264_ANNEX_B,
        stream,
        epoch: 1,
        sequence: 2,
        keySequence: 1,
        ptsMicros: 17_666,
        width: 2560,
        height: 1600,
      },
      new Uint8Array([0, 0, 0, 1, 0x41, 0x99]),
    );
    const poster = encodePosterRecord(
      { mime: MediaPosterMime.JPEG, stream, epoch: 1, width: 640, height: 400 },
      new Uint8Array([0xff, 0xd8, 0x11, 0xff, 0xd9]),
    );

    h.ingest(cfg);
    h.ingest(f1);
    h.ingest(f2);
    h.ingest(poster);

    expect((await r1.nextRecord()).type).toBe(MediaRecordType.CONFIG);
    expect(await r1.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "live", epoch: 1 },
    });
    const recv1 = await r1.nextRecord();
    const recv2 = await r1.nextRecord();
    expect(recv1.type === MediaRecordType.FRAME && recv1.header.sequence).toBe(1);
    expect(recv2.type === MediaRecordType.FRAME && recv2.header.sequence).toBe(2);
    // Producer received cumulative ACKs immediately
    expect(h.producerOutbound).toContainEqual({
      type: MediaRecordType.ACK,
      stream,
      epoch: 1,
      sequence: 2,
    });
    // Poster fed TabStills without hitting active live viewer
    expect(h.posters).toEqual([{ sessionId: "bsn_1", surfaceId: "tab_1", bytes: 5 }]);

    // 3. Viewer 2 joins warm stream -> gets OPEN, CONFIG, STATE live, REPLAY_THROUGH(2), f1, f2 (0 extra starts!)
    const v2 = await connectWs(h.wsUrl);
    cleanups.push(() => v2.close());
    const r2 = makeSocketReader(v2);
    v2.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: { requestId: "req-2", sessionId: "bsn_1", surfaceId: "tab_1", mode: "watch" },
      }),
    );
    expect((await r2.nextRecord()).type).toBe(MediaRecordType.OPEN);
    expect((await r2.nextRecord()).type).toBe(MediaRecordType.CONFIG);
    expect((await r2.nextRecord()).type).toBe(MediaRecordType.STATE);
    expect(await r2.nextRecord()).toEqual({
      type: MediaRecordType.REPLAY_THROUGH,
      stream,
      body: { epoch: 1, sequence: 2 },
    });
    const j1 = await r2.nextRecord();
    const j2 = await r2.nextRecord();
    expect(j1.type === MediaRecordType.FRAME && j1.header.sequence).toBe(1);
    expect(j2.type === MediaRecordType.FRAME && j2.header.sequence).toBe(2);
    expect(h.starts).toHaveLength(1);

    // 4. Both viewers unsubscribe -> stream stays warm for 20s; reconnecting with have=(1,1) gets only delta f2!
    v1.send(encodeControlRecord({ type: MediaRecordType.UNSUBSCRIBE, stream, body: { stream } }));
    v2.send(encodeControlRecord({ type: MediaRecordType.UNSUBSCRIBE, stream, body: { stream } }));
    await vi.waitFor(() => {
      // Wait for WS UNSUBSCRIBE frames to flush; stream remains warm without stopping producer.
      expect(v1.bufferedAmount + v2.bufferedAmount).toBe(0);
    });
    expect(h.stops).toHaveLength(0);

    v1.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: "req-3",
          sessionId: "bsn_1",
          surfaceId: "tab_1",
          mode: "control",
          have: {
            epoch: 1,
            sequence: 1,
            ...(open1.body.instanceId ? { instanceId: open1.body.instanceId } : {}),
          },
        },
      }),
    );
    expect((await r1.nextRecord()).type).toBe(MediaRecordType.OPEN);
    expect((await r1.nextRecord()).type).toBe(MediaRecordType.STATE);
    const deltaOnly = await r1.nextRecord();
    expect(deltaOnly.type === MediaRecordType.FRAME && deltaOnly.header.sequence).toBe(2);
    expect(h.starts).toHaveLength(1);

    // 5. Unsubscribe and expire warm linger -> producer stops cleanly
    v1.send(encodeControlRecord({ type: MediaRecordType.UNSUBSCRIBE, stream, body: { stream } }));
    await vi.waitFor(() => {
      h.advance(21_000);
      h.hub.sweep();
      expect(h.stops).toEqual([{ stream, sessionId: "bsn_1", surfaceId: "tab_1" }]);
    });
    expect(h.hub.streamCount).toBe(0);
  });

  it("handles tab sleep without waking and serves KEYREQ from ring before hitting producer", async () => {
    const h = await createHarness();
    const v1 = await connectWs(h.wsUrl);
    cleanups.push(() => v1.close());
    const r1 = makeSocketReader(v1);

    v1.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: { requestId: "req-1", sessionId: "bsn_2", surfaceId: "tab_2", mode: "control" },
      }),
    );
    const open = await r1.nextRecord();
    if (open.type !== MediaRecordType.OPEN) throw new Error("expected OPEN");
    const stream = open.stream;
    await r1.nextRecord(); // starting

    const epoch1 = (1 << 16) | 1;
    const f1 = encodeFrameRecord(
      {
        flags: MediaFrameFlags.KEY,
        codec: MediaCodec.H264_ANNEX_B,
        stream,
        epoch: epoch1,
        sequence: 1,
        keySequence: 1,
        ptsMicros: 500,
        width: 1280,
        height: 720,
      },
      new Uint8Array([0, 0, 0, 1, 0x65, 0x01]),
    );
    h.ingest(f1);
    await r1.nextRecord(); // live
    await r1.nextRecord(); // f1

    // Viewer requests KEYREQ -> served straight from ring without sending KEYREQ to producer!
    const outboundBefore = h.producerOutbound.length;
    v1.send(encodeKeyReqRecord(stream, epoch1));
    expect((await r1.nextRecord()).type).toBe(MediaRecordType.REPLAY_THROUGH);
    const replayed = await r1.nextRecord();
    expect(replayed.type === MediaRecordType.FRAME && replayed.header.sequence).toBe(1);
    expect(h.producerOutbound.slice(outboundBefore)).toEqual([]);

    // Ack and verify sleep stops producer and emits STATE asleep
    v1.send(encodeAckRecord(stream, epoch1, 1));
    h.hub.notifyTargetAsleep("bsn_2", "tab_2");
    expect(await r1.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "asleep", epoch: epoch1 },
    });
    expect(h.stops).toEqual([{ stream, sessionId: "bsn_2", surfaceId: "tab_2" }]);

    // P0-7: waking the tab resumes streaming cleanly without unsubscribing
    h.hub.notifyTargetAwake("bsn_2", "tab_2");
    expect(await r1.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "starting", epoch: epoch1 },
    });
    expect(h.starts).toHaveLength(2);

    // P0-4: producer restarts in generation 2 with sequence resetting to 1 without teardown!
    const epoch2 = (2 << 16) | 1;
    const f2Key = encodeFrameRecord(
      {
        flags: MediaFrameFlags.KEY,
        codec: MediaCodec.H264_ANNEX_B,
        stream,
        epoch: epoch2,
        sequence: 1,
        keySequence: 1,
        ptsMicros: 1000,
        width: 1280,
        height: 720,
      },
      new Uint8Array([0, 0, 0, 1, 0x65, 0x02]),
    );
    h.ingest(f2Key);
    expect(await r1.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "live", epoch: epoch2 },
    });
    const resumedFrame = await r1.nextRecord();
    expect(
      resumedFrame.type === MediaRecordType.FRAME &&
        resumedFrame.header.epoch === epoch2 &&
        resumedFrame.header.sequence === 1,
    ).toBe(true);
  });

  it("P0-8 & P0-9: handles same-viewer duplicate SUBSCRIBE in place and closes viewer on auth session end", async () => {
    const h = await createHarness({ warmLingerMs: 500 });
    const v1 = await connectWs(h.wsUrl);
    cleanups.push(() => v1.close());
    const r1 = makeSocketReader(v1);

    v1.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: { requestId: "req-a", sessionId: "bsn_3", surfaceId: "tab_3", mode: "control" },
      }),
    );
    const openA = await r1.nextRecord();
    expect(openA.type).toBe(MediaRecordType.OPEN);
    await r1.nextRecord(); // starting

    // Duplicate SUBSCRIBE on the same viewer replaces in-place without arming warm linger or tearing down.
    v1.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: { requestId: "req-b", sessionId: "bsn_3", surfaceId: "tab_3", mode: "control" },
      }),
    );
    const openB = await r1.nextRecord();
    expect(openB.type).toBe(MediaRecordType.OPEN);
    await r1.nextRecord(); // starting
    h.advance(1_000);
    h.hub.sweep();
    expect(h.hub.streamCount).toBe(1);

    // Ending the viewer's auth session immediately closes the media socket with loginEnded.
    h.hub.closeAuthSession("auth-1");
    const closed = await r1.waitClose();
    expect(closed.code).toBe(mediaCloseCodes.loginEnded);
  });

  it("closes with updateRequired (4010) on unsupported media wire version", async () => {
    const h = await createHarness();
    const v1 = await connectWs(h.wsUrl);
    cleanups.push(() => v1.close());
    const r1 = makeSocketReader(v1);

    const badVersion = encodeAckRecord(1, 0, 1);
    badVersion[0] = 99;
    v1.send(badVersion);
    const closed = await r1.waitClose();
    expect(closed.code).toBe(mediaCloseCodes.updateRequired);
  });

  it("P0-3 & P1-1: restarts producer with monotonic minGeneration on sleep->wake and uplink reconnect", async () => {
    const h = await createHarness();
    const v1 = await connectWs(h.wsUrl);
    cleanups.push(() => v1.close());
    const r1 = makeSocketReader(v1);

    v1.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: { requestId: "req-gen", sessionId: "bsn_gen", surfaceId: "tab_gen", mode: "control" },
      }),
    );
    const open = await r1.nextRecord();
    expect(open.type).toBe(MediaRecordType.OPEN);
    if (open.type !== MediaRecordType.OPEN) throw new Error("expected OPEN");
    const stream = open.stream;
    await r1.nextRecord(); // starting

    const gen1Epoch = (1 << 16) | 1;
    h.ingest(
      encodeControlRecord({
        type: MediaRecordType.CONFIG,
        stream,
        body: {
          epoch: gen1Epoch,
          codec: MediaCodec.H264_ANNEX_B,
          viewportWidth: 1280,
          viewportHeight: 800,
          captureWidth: 1280,
          captureHeight: 800,
          deviceScaleFactor: 1,
          geometryRevision: 1,
        },
      }),
    );
    h.ingest(
      encodeFrameRecord(
        {
          flags: MediaFrameFlags.KEY,
          codec: MediaCodec.H264_ANNEX_B,
          stream,
          epoch: gen1Epoch,
          sequence: 1,
          keySequence: 1,
          ptsMicros: 1_000,
          width: 1280,
          height: 800,
        },
        new Uint8Array([0, 0, 0, 1, 0x65, 0x01]),
      ),
    );
    await r1.nextRecord(1_000, "gen1Cfg"); // CONFIG
    await r1.nextRecord(1_000, "gen1Live"); // live
    await r1.nextRecord(1_000, "gen1Frame"); // frame

    // P1-1: Sleep -> Wake must request minGeneration = 2 so new TabStream emits > gen1Epoch cleanly!
    h.hub.notifyTargetAsleep("bsn_gen", "tab_gen");
    await r1.nextRecord(1_000, "asleep"); // asleep
    h.hub.notifyTargetAwake("bsn_gen", "tab_gen");
    await r1.nextRecord(1_000, "wakeStarting"); // starting
    expect(h.starts.at(-1)?.minGeneration).toBe(2);

    const gen2Epoch = (2 << 16) | 1;
    h.ingest(
      encodeControlRecord({
        type: MediaRecordType.CONFIG,
        stream,
        body: {
          epoch: gen2Epoch,
          codec: MediaCodec.H264_ANNEX_B,
          viewportWidth: 1280,
          viewportHeight: 800,
          captureWidth: 1280,
          captureHeight: 800,
          deviceScaleFactor: 1,
          geometryRevision: 2,
        },
      }),
    );
    h.ingest(
      encodeFrameRecord(
        {
          flags: MediaFrameFlags.KEY,
          codec: MediaCodec.H264_ANNEX_B,
          stream,
          epoch: gen2Epoch,
          sequence: 1,
          keySequence: 1,
          ptsMicros: 2_000,
          width: 1280,
          height: 800,
        },
        new Uint8Array([0, 0, 0, 1, 0x65, 0x02]),
      ),
    );
    const wakeCfg = await r1.nextRecord(1_000, "wakeCfg");
    expect(wakeCfg.type === MediaRecordType.CONFIG && wakeCfg.body.epoch).toBe(gen2Epoch);
    const wakeLive = await r1.nextRecord(1_000, "wakeLive");
    expect(wakeLive.type === MediaRecordType.STATE && wakeLive.body.state).toBe("live");
    const wakeFrame = await r1.nextRecord(1_000, "wakeFrame");
    expect(wakeFrame.type === MediaRecordType.FRAME && wakeFrame.header.epoch).toBe(gen2Epoch);

    // P0-3: Producer detaches -> enters grace -> reattaches inside 5s -> Hub re-issues startProducer(minGeneration=3)
    // AND arms first-frame deadline so streams never freeze silently!
    h.hub.notifyProducerLost("runner-1", "uplink-closed");
    const graceState = await r1.nextRecord(1_000, "graceState");
    expect(graceState.type === MediaRecordType.STATE && graceState.body.state).toBe("starting");

    const uplinkUrl = new URL("/internal/v1/media", h.wsUrl);
    const uplinkWs = await connectWs(uplinkUrl.toString(), {
      Authorization: "Bearer uplink-ticket-1",
    });
    cleanups.push(() => uplinkWs.close());

    await vi.waitFor(() => {
      expect(h.starts.at(-1)?.minGeneration).toBe(3);
    });
    await r1.nextRecord(1_000, "restartStarting"); // starting from restart

    const gen3Epoch = (3 << 16) | 1;
    uplinkWs.send(
      encodeControlRecord({
        type: MediaRecordType.CONFIG,
        stream,
        body: {
          epoch: gen3Epoch,
          codec: MediaCodec.H264_ANNEX_B,
          viewportWidth: 1280,
          viewportHeight: 800,
          captureWidth: 1280,
          captureHeight: 800,
          deviceScaleFactor: 1,
          geometryRevision: 3,
        },
      }),
    );
    uplinkWs.send(
      encodeFrameRecord(
        {
          flags: MediaFrameFlags.KEY,
          codec: MediaCodec.H264_ANNEX_B,
          stream,
          epoch: gen3Epoch,
          sequence: 1,
          keySequence: 1,
          ptsMicros: 3_000,
          width: 1280,
          height: 800,
        },
        new Uint8Array([0, 0, 0, 1, 0x65, 0x03]),
      ),
    );
    const reCfg = await r1.nextRecord(3_000, "reCfg");
    expect(reCfg.type === MediaRecordType.CONFIG && reCfg.body.epoch).toBe(gen3Epoch);
    const reLive = await r1.nextRecord(3_000, "reLive");
    expect(reLive.type === MediaRecordType.STATE && reLive.body.state).toBe("live");
    const reFrame = await r1.nextRecord(3_000, "reFrame");
    expect(reFrame.type === MediaRecordType.FRAME && reFrame.header.epoch).toBe(gen3Epoch);
  });

  it("P1-5, P1-7 & P2: re-evaluates resolution on join/leave, answers unknown streams with CLOSE, and preserves delta resume without resending CONFIG", async () => {
    const h = await createHarness({ warmLingerMs: 0 });
    const vWatch = await connectWs(h.wsUrl);
    const vControl = await connectWs(h.wsUrl);
    cleanups.push(
      () => vWatch.close(),
      () => vControl.close(),
    );
    const rWatch = makeSocketReader(vWatch);
    const rControl = makeSocketReader(vControl);

    // 1. Watch thumbnail joins at 256px.
    vWatch.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: "watch-1",
          sessionId: "bsn_res",
          surfaceId: "tab_res",
          mode: "watch",
          maxLongSide: 256,
        },
      }),
    );
    const openWatch = await rWatch.nextRecord();
    if (openWatch.type !== MediaRecordType.OPEN) {
      throw new Error(`Expected OPEN, got ${openWatch.type}`);
    }
    const stream = openWatch.stream;
    const instanceId = openWatch.body.instanceId ?? "";
    await rWatch.nextRecord(); // starting
    expect(h.starts[0]?.maxLongSide).toBe(256);

    h.ingest(
      encodeControlRecord({
        type: MediaRecordType.CONFIG,
        stream,
        body: {
          epoch: 1,
          codec: MediaCodec.H264_ANNEX_B,
          viewportWidth: 1280,
          viewportHeight: 800,
          captureWidth: 256,
          captureHeight: 160,
          deviceScaleFactor: 1,
          geometryRevision: 1,
        },
      }),
    );
    h.ingest(
      encodeFrameRecord(
        {
          flags: MediaFrameFlags.KEY,
          codec: MediaCodec.H264_ANNEX_B,
          stream,
          epoch: 1,
          sequence: 1,
          keySequence: 1,
          ptsMicros: 1_000,
          width: 256,
          height: 160,
        },
        new Uint8Array([0, 0, 0, 1, 0x65, 0x01]),
      ),
    );
    await rWatch.nextRecord(); // CONFIG
    await rWatch.nextRecord(); // live
    await rWatch.nextRecord(); // frame 1

    // 2. High-res control viewer joins -> Hub IMMEDIATELY sends RATE upgrade to producer!
    const outboundBeforeJoin = h.producerOutbound.length;
    vControl.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: "ctrl-1",
          sessionId: "bsn_res",
          surfaceId: "tab_res",
          mode: "control",
          maxLongSide: 1920,
          have: { epoch: 1, sequence: 1, instanceId: instanceId! },
        },
      }),
    );
    expect((await rControl.nextRecord()).type).toBe(MediaRecordType.OPEN);
    expect((await rControl.nextRecord()).type).toBe(MediaRecordType.STATE); // live (delta caught up!)

    const rateOnJoin = h.producerOutbound
      .slice(outboundBeforeJoin)
      .find((rec) => rec.type === MediaRecordType.RATE);
    expect(rateOnJoin?.type === MediaRecordType.RATE && rateOnJoin.maxLongSide).toBe(1920);

    // 3. First live frame after delta resume must NOT resend CONFIG!
    h.ingest(
      encodeFrameRecord(
        {
          flags: 0,
          codec: MediaCodec.H264_ANNEX_B,
          stream,
          epoch: 1,
          sequence: 2,
          keySequence: 1,
          ptsMicros: 2_000,
          width: 256,
          height: 160,
        },
        new Uint8Array([0, 0, 0, 1, 0x41, 0x02]),
      ),
    );
    const nextForControl = await rControl.nextRecord();
    expect(nextForControl.type).toBe(MediaRecordType.FRAME);

    // 4. Control viewer leaves -> Hub immediately drops producer resolution back to 256px.
    const outboundBeforeLeave = h.producerOutbound.length;
    vControl.send(
      encodeControlRecord({
        type: MediaRecordType.UNSUBSCRIBE,
        stream,
        body: { stream, requestId: "ctrl-1" },
      }),
    );
    await vi.waitFor(() => {
      const rateOnLeave = h.producerOutbound
        .slice(outboundBeforeLeave)
        .find((rec) => rec.type === MediaRecordType.RATE);
      expect(rateOnLeave?.type === MediaRecordType.RATE && rateOnLeave.maxLongSide).toBe(256);
    });

    // 5. P1-7: Unknown producer stream handle receives CLOSE(unknown-stream) immediately!
    const outboundBeforeOrphan = h.producerOutbound.length;
    h.ingest(
      encodeFrameRecord(
        {
          flags: MediaFrameFlags.KEY,
          codec: MediaCodec.H264_ANNEX_B,
          stream: 999,
          epoch: 1,
          sequence: 1,
          keySequence: 1,
          ptsMicros: 1_000,
          width: 640,
          height: 480,
        },
        new Uint8Array([0, 0, 0, 1, 0x65, 0x99]),
      ),
    );
    const closeOrphan = h.producerOutbound
      .slice(outboundBeforeOrphan)
      .find((rec) => rec.type === MediaRecordType.CLOSE && rec.stream === 999);
    expect(closeOrphan?.type === MediaRecordType.CLOSE && closeOrphan.body.reason).toBe(
      "unknown-stream",
    );
  });

  it("P1-1: drops and ACKs stale-epoch and stale-generation frames without tearing down or satisfying restart readiness", async () => {
    const h = await createHarness();
    const v1 = await connectWs(h.wsUrl);
    cleanups.push(() => v1.close());
    const r1 = makeSocketReader(v1);

    v1.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: "req-stale",
          sessionId: "bsn_stale",
          surfaceId: "tab_stale",
          mode: "control",
        },
      }),
    );
    const open = await r1.nextRecord();
    if (open.type !== MediaRecordType.OPEN) throw new Error("expected OPEN");
    const stream = open.stream;
    await r1.nextRecord(); // starting

    const gen1Epoch1 = (1 << 16) | 1;
    const gen1Epoch2 = (1 << 16) | 2;
    const gen2Epoch1 = (2 << 16) | 1;

    // Gen 1 becomes live at epoch 0x00010002.
    h.ingest(
      encodeFrameRecord(
        {
          flags: MediaFrameFlags.KEY,
          codec: MediaCodec.H264_ANNEX_B,
          stream,
          epoch: gen1Epoch2,
          sequence: 1,
          keySequence: 1,
          ptsMicros: 1_000,
          width: 1280,
          height: 720,
        },
        new Uint8Array([0, 0, 0, 1, 0x65, 0x01]),
      ),
    );
    await r1.nextRecord(); // live
    await r1.nextRecord(); // f1

    // Late frame from earlier local epoch (0x00010001 < 0x00010002) is silently dropped + ACKed.
    const outboundBeforeOldEpoch = h.producerOutbound.length;
    h.ingest(
      encodeFrameRecord(
        {
          flags: MediaFrameFlags.NONE,
          codec: MediaCodec.H264_ANNEX_B,
          stream,
          epoch: gen1Epoch1,
          sequence: 5,
          keySequence: 1,
          ptsMicros: 1_500,
          width: 1280,
          height: 720,
        },
        new Uint8Array([0, 0, 0, 1, 0x41, 0x05]),
      ),
    );
    expect(h.hub.streamCount).toBe(1);
    expect(h.producerOutbound.slice(outboundBeforeOldEpoch)).toContainEqual({
      type: MediaRecordType.ACK,
      stream,
      epoch: gen1Epoch1,
      sequence: 5,
    });

    // Sleep -> wake restarts stream requiring minGeneration = 2.
    h.hub.notifyTargetAsleep("bsn_stale", "tab_stale");
    await r1.nextRecord(); // asleep
    h.hub.notifyTargetAwake("bsn_stale", "tab_stale");
    await r1.nextRecord(); // starting
    expect(h.starts.at(-1)?.minGeneration).toBe(2);

    // Pre-restart stale-generation keyframe (gen 1, even with higher localEpoch 3) MUST be
    // silently dropped + ACKed and MUST NOT satisfy firstFrameReceived (stream stays starting).
    const gen1Epoch3 = (1 << 16) | 3;
    const outboundBeforeStaleGen = h.producerOutbound.length;
    h.ingest(
      encodeFrameRecord(
        {
          flags: MediaFrameFlags.KEY,
          codec: MediaCodec.H264_ANNEX_B,
          stream,
          epoch: gen1Epoch3,
          sequence: 1,
          keySequence: 1,
          ptsMicros: 2_000,
          width: 1280,
          height: 720,
        },
        new Uint8Array([0, 0, 0, 1, 0x65, 0x02]),
      ),
    );
    expect(h.hub.streamCount).toBe(1);
    expect(h.producerOutbound.slice(outboundBeforeStaleGen)).toContainEqual({
      type: MediaRecordType.ACK,
      stream,
      epoch: gen1Epoch3,
      sequence: 1,
    });

    // Real gen-2 keyframe arrives -> transitions to live and delivers to viewer cleanly!
    h.ingest(
      encodeFrameRecord(
        {
          flags: MediaFrameFlags.KEY,
          codec: MediaCodec.H264_ANNEX_B,
          stream,
          epoch: gen2Epoch1,
          sequence: 1,
          keySequence: 1,
          ptsMicros: 3_000,
          width: 1280,
          height: 720,
        },
        new Uint8Array([0, 0, 0, 1, 0x65, 0x03]),
      ),
    );
    const liveRec = await r1.nextRecord();
    expect(liveRec).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "live", epoch: gen2Epoch1 },
    });
    const frameRec = await r1.nextRecord();
    expect(frameRec.type === MediaRecordType.FRAME && frameRec.header.epoch).toBe(gen2Epoch1);

    // Same-epoch non-monotonic sequence (seq <= lastSequence) STILL tears down as invalid.
    h.ingest(
      encodeFrameRecord(
        {
          flags: MediaFrameFlags.NONE,
          codec: MediaCodec.H264_ANNEX_B,
          stream,
          epoch: gen2Epoch1,
          sequence: 1,
          keySequence: 1,
          ptsMicros: 3_500,
          width: 1280,
          height: 720,
        },
        new Uint8Array([0, 0, 0, 1, 0x41, 0x01]),
      ),
    );
    const closeRec = await r1.nextRecord();
    expect(closeRec.type === MediaRecordType.CLOSE && closeRec.body.reason).toBe(
      "invalid-media-record",
    );
    expect(h.hub.streamCount).toBe(0);
  });

  it("P1-6: synchronously closes active uplink on notifyProducerLost and tears down immediately on revoked", async () => {
    const h = await createHarness();
    const uplinkUrl = new URL("/internal/v1/media", h.wsUrl);
    h.hub.notifyProducerAttached("runner-1", "aux-1");

    const uplink1 = await connectWs(uplinkUrl.toString(), {
      Authorization: "Bearer uplink-revoke-1",
    });
    cleanups.push(() => uplink1.close());
    const uplink1Reader = makeSocketReader(uplink1);

    const v1 = await connectWs(h.wsUrl);
    cleanups.push(() => v1.close());
    const r1 = makeSocketReader(v1);

    v1.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: { requestId: "req-rev", sessionId: "bsn_rev", surfaceId: "tab_rev", mode: "control" },
      }),
    );
    const open = await r1.nextRecord();
    if (open.type !== MediaRecordType.OPEN) throw new Error("expected OPEN");
    const stream = open.stream;
    await r1.nextRecord(); // starting

    // Mismatched auxiliaryStreamId is ignored: neither uplink nor stream closes.
    h.hub.notifyProducerLost("runner-1", "revoked", "aux-stale");
    expect(h.hub.streamCount).toBe(1);
    expect(uplink1.readyState).toBe(WebSocket.OPEN);

    // Matching auxiliaryStreamId with reason="revoked" synchronously closes uplink with accessEnded
    // AND tears down the stream immediately with tryAgain: false (no 5s grace window).
    h.hub.notifyProducerLost("runner-1", "revoked", "aux-1");
    const uplinkClose = await uplink1Reader.waitClose();
    expect(uplinkClose.code).toBe(mediaCloseCodes.accessEnded);

    const viewerClose = await r1.nextRecord();
    expect(viewerClose).toEqual({
      type: MediaRecordType.CLOSE,
      stream,
      body: { reason: "revoked", code: mediaCloseCodes.accessEnded, tryAgain: false },
    });
    expect(h.hub.streamCount).toBe(0);

    // Non-revoked detach still closes the matching uplink synchronously while entering grace.
    h.hub.notifyProducerAttached("runner-1", "aux-1");
    const uplink2 = await connectWs(uplinkUrl.toString(), {
      Authorization: "Bearer uplink-detach-2",
    });
    cleanups.push(() => uplink2.close());
    const uplink2Reader = makeSocketReader(uplink2);

    v1.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: { requestId: "req-det", sessionId: "bsn_det", surfaceId: "tab_det", mode: "control" },
      }),
    );
    const open2 = await r1.nextRecord();
    if (open2.type !== MediaRecordType.OPEN) throw new Error("expected OPEN");
    await r1.nextRecord(); // starting

    h.hub.notifyProducerLost("runner-1", "transport-disconnected", "aux-1");
    const uplink2Close = await uplink2Reader.waitClose();
    expect(uplink2Close.code).toBe(mediaCloseCodes.tryAgain);
    const graceState = await r1.nextRecord();
    expect(graceState.type === MediaRecordType.STATE && graceState.body.state).toBe("starting");
    expect(h.hub.streamCount).toBe(1);
  });

  it("P1-5: invokes onDetached viewing holds on unsubscribe, in-place replace, teardown, and reauthorize", async () => {
    let activeHolds = 0;
    let totalAcquired = 0;
    const reauthFlags: boolean[] = [];

    const hub = new MediaHub({
      warmLingerMs: 0,
      authorizeViewer: async ({ sessionId, surfaceId, reauthorize }) => {
        reauthFlags.push(Boolean(reauthorize));
        totalAcquired += 1;
        activeHolds += 1;
        let released = false;
        return {
          allowed: true,
          targetKey: targetKeyOf(sessionId, surfaceId),
          producerId: "runner-hold",
          state: "starting",
          onDetached: () => {
            if (released) return;
            released = true;
            activeHolds -= 1;
          },
        };
      },
      startProducer: async () => undefined,
      stopProducer: async () => undefined,
    });
    const app = fastify();
    registerMediaRoutes(app, {
      hub,
      authenticator: {
        authenticateSession: async () => ({ id: "auth-hold", user: { id: userA } }),
      },
    });
    const addr = await app.listen({ host: "127.0.0.1", port: 0 });
    const wsUrl = `${addr.replace("http://", "ws://")}/v1/media`;
    cleanups.push(() => app.close());

    const v1 = await connectWs(wsUrl);
    cleanups.push(() => v1.close());
    const r1 = makeSocketReader(v1);

    v1.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: { requestId: "h-1", sessionId: "bsn_h", surfaceId: "tab_h", mode: "watch" },
      }),
    );
    const open1 = await r1.nextRecord();
    if (open1.type !== MediaRecordType.OPEN) throw new Error("expected OPEN");
    await r1.nextRecord(); // starting
    expect(activeHolds).toBe(1);

    // Duplicate in-place SUBSCRIBE acquires new hold and releases old hold cleanly (still 1).
    v1.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: { requestId: "h-2", sessionId: "bsn_h", surfaceId: "tab_h", mode: "control" },
      }),
    );
    await r1.nextRecord(); // OPEN
    await r1.nextRecord(); // starting
    expect(totalAcquired).toBe(2);
    expect(activeHolds).toBe(1);

    // Unsubscribe releases the hold back to 0.
    v1.send(
      encodeControlRecord({
        type: MediaRecordType.UNSUBSCRIBE,
        stream: open1.stream,
        body: { stream: open1.stream },
      }),
    );
    await vi.waitFor(() => expect(activeHolds).toBe(0));

    // Teardown (e.g. target closed) also releases the hold cleanly.
    v1.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: { requestId: "h-3", sessionId: "bsn_h", surfaceId: "tab_h", mode: "watch" },
      }),
    );
    await r1.nextRecord(); // OPEN
    await r1.nextRecord(); // starting
    expect(activeHolds).toBe(1);
    hub.notifyTargetClosed("bsn_h", "tab_h");
    await r1.nextRecord(); // CLOSE
    expect(activeHolds).toBe(0);
    expect(reauthFlags).toEqual([false, false, false]);
  });

  it("marks STATE live with caughtUp: true when a reconnecting viewer already holds the latest frame", async () => {
    const h = await createHarness();
    const v1 = await connectWs(h.wsUrl);
    cleanups.push(() => v1.close());
    const r1 = makeSocketReader(v1);

    v1.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: { requestId: "cu-1", sessionId: "bsn_cu", surfaceId: "tab_cu", mode: "control" },
      }),
    );
    const open1 = await r1.nextRecord();
    if (open1.type !== MediaRecordType.OPEN) throw new Error("expected OPEN");
    await r1.nextRecord(); // starting

    h.ingest(
      encodeControlRecord({
        type: MediaRecordType.CONFIG,
        stream: open1.stream,
        body: {
          epoch: 1,
          codec: MediaCodec.H264_ANNEX_B,
          viewportWidth: 1280,
          viewportHeight: 800,
          captureWidth: 2560,
          captureHeight: 1600,
          deviceScaleFactor: 2,
          geometryRevision: 1,
        },
      }),
    );
    h.ingest(
      encodeFrameRecord(
        {
          flags: MediaFrameFlags.KEY,
          codec: MediaCodec.H264_ANNEX_B,
          stream: open1.stream,
          epoch: 1,
          sequence: 1,
          keySequence: 1,
          ptsMicros: 1_000,
          width: 2560,
          height: 1600,
        },
        new Uint8Array([0, 0, 0, 1, 0x65, 0x01]),
      ),
    );
    h.ingest(
      encodeFrameRecord(
        {
          flags: MediaFrameFlags.NONE,
          codec: MediaCodec.H264_ANNEX_B,
          stream: open1.stream,
          epoch: 1,
          sequence: 2,
          keySequence: 1,
          ptsMicros: 17_666,
          width: 2560,
          height: 1600,
        },
        new Uint8Array([0, 0, 0, 1, 0x41, 0x02]),
      ),
    );
    await r1.nextRecord(); // CONFIG
    const liveInitial = await r1.nextRecord();
    expect(liveInitial.type === MediaRecordType.STATE && liveInitial.body.caughtUp).toBeUndefined();
    await r1.nextRecord(); // FRAME 1
    await r1.nextRecord(); // FRAME 2

    // Viewer reconnects at the exact head (epoch=1, seq=2) on a static page -> caughtUp: true!
    const v2 = await connectWs(h.wsUrl);
    cleanups.push(() => v2.close());
    const r2 = makeSocketReader(v2);
    v2.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: "cu-2",
          sessionId: "bsn_cu",
          surfaceId: "tab_cu",
          mode: "control",
          have: { epoch: 1, sequence: 2, instanceId: open1.body.instanceId! },
        },
      }),
    );
    const open2 = await r2.nextRecord();
    expect(open2.type).toBe(MediaRecordType.OPEN);
    const stateCaughtUp = await r2.nextRecord();
    expect(stateCaughtUp).toEqual({
      type: MediaRecordType.STATE,
      stream: open1.stream,
      body: { state: "live", epoch: 1, caughtUp: true },
    });

    // Viewer reconnecting behind head (epoch=1, seq=1) gets delta frame 2 and caughtUp is NOT set.
    const v3 = await connectWs(h.wsUrl);
    cleanups.push(() => v3.close());
    const r3 = makeSocketReader(v3);
    v3.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: "cu-3",
          sessionId: "bsn_cu",
          surfaceId: "tab_cu",
          mode: "control",
          have: { epoch: 1, sequence: 1, instanceId: open1.body.instanceId! },
        },
      }),
    );
    await r3.nextRecord(); // OPEN
    const stateDelta = await r3.nextRecord();
    expect(stateDelta).toEqual({
      type: MediaRecordType.STATE,
      stream: open1.stream,
      body: { state: "live", epoch: 1 },
    });
    const deltaFrame = await r3.nextRecord();
    expect(deltaFrame.type === MediaRecordType.FRAME && deltaFrame.header.sequence).toBe(2);
  });
});
