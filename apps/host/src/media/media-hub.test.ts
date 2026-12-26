import fastify from "fastify";
import { EventEmitter, once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { UserId } from "@opensteer/core";
import { displayFirstFrameTimeoutMs } from "@opensteer/protocol";
import { displayMaxMaxLongSide, displayMinMaxLongSide } from "@opensteer/protocol/display-stream";
import {
  ViewerStreamPacer,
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
  encodeRateRecord,
  normalizeH264ZeroReorder,
  readFrameHeader,
  type MediaCodecValue,
  type MediaRecord,
  type MediaDisplaySource,
} from "@opensteer/media";
import {
  MediaHub,
  mediaCloseCodes,
  targetKeyOf,
  type MediaHubOptions,
  type MediaSubscriptionAttachment,
  type MediaViewerRequest,
} from "./media-hub.js";
import { registerMediaRoutes } from "./media-routes.js";
import { mediaRouter } from "./media-service.js";
import { fakeNativeMedia, windowId } from "./native-media-provider.test-support.js";

const userA = "usr_00000000-0000-4000-8000-000000000001" as UserId;
const userB = "usr_00000000-0000-4000-8000-000000000002" as UserId;

function controlledViewer(hub: MediaHub, userId = userA, authSessionId = "auth-test") {
  const received: MediaRecord[] = [];
  let ping = "";
  let pings = 0;
  const writes: Array<() => void> = [];
  const socket = Object.assign(new EventEmitter(), {
    OPEN: WebSocket.OPEN,
    readyState: WebSocket.OPEN as number,
    bufferedAmount: 0,
    ping: (payload: string) => {
      ping = payload;
      pings++;
    },
    send: (bytes: Uint8Array, _options: unknown, done: () => void) => {
      received.push(decodeMediaRecord(bytes));
      writes.push(done);
    },
    close: () => {
      socket.readyState = WebSocket.CLOSED;
      socket.emit("close");
    },
  });
  hub.attachViewerSocket(socket as unknown as WebSocket, { userId, authSessionId });
  return {
    received,
    buffer(bytes: number) {
      socket.bufferedAmount = bytes;
      if (!bytes) for (const done of writes.splice(0)) done();
    },
    pings: () => pings,
    pong: () => socket.emit("pong", Buffer.from(ping)),
    send: (record: Uint8Array) => socket.emit("message", Buffer.from(record), true),
    close: socket.close,
  };
}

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
    /** Everything received so far, without waiting, added to `into`. */
    drainInto(into: MediaRecord[]): MediaRecord[] {
      into.push(...queue.splice(0).map((raw) => decodeMediaRecord(raw)));
      return into;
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

function subscribe(
  ws: WebSocket,
  body: {
    readonly requestId: string;
    readonly sessionId: string;
    readonly surfaceId: string;
    readonly mode: "control" | "watch";
    readonly maxLongSide?: number;
    readonly viewLongSide?: number;
  },
): void {
  const { sessionId, surfaceId, ...rest } = body;
  ws.send(
    encodeControlRecord({
      type: MediaRecordType.SUBSCRIBE,
      stream: 0,
      body: {
        maxLongSide: 4096,
        viewLongSide: 2560,
        ...rest,
        target: { kind: "browser", sessionId, surfaceId },
      },
    }),
  );
}

function frame(
  stream: number,
  epoch: number,
  sequence: number,
  options: {
    readonly key?: boolean;
    readonly keySequence?: number;
    readonly codec?: MediaCodecValue;
    readonly width?: number;
    readonly height?: number;
    readonly bytes?: number;
  } = {},
): Uint8Array {
  const key = options.key ?? false;
  const payload = new Uint8Array(options.bytes ?? 6);
  payload.set([0, 0, 0, 1, key ? 0x65 : 0x41, sequence & 0xff].slice(0, payload.byteLength));
  return encodeFrameRecord(
    {
      flags: key ? MediaFrameFlags.KEY : MediaFrameFlags.NONE,
      codec: options.codec ?? MediaCodec.H264_ANNEX_B,
      stream,
      epoch,
      sequence,
      keySequence: options.keySequence ?? (key ? sequence : 1),
      ptsMicros: sequence * 16_666,
      width: options.width ?? 1280,
      height: options.height ?? 800,
    },
    payload,
  );
}

function config(stream: number, epoch: number, geometryRevision = 1, display = false): Uint8Array {
  return encodeControlRecord({
    type: MediaRecordType.CONFIG,
    stream,
    body: {
      epoch,
      codec: MediaCodec.H264_ANNEX_B,
      viewportWidth: 1280,
      viewportHeight: 800,
      captureWidth: 1280,
      captureHeight: 800,
      deviceScaleFactor: 1,
      geometryRevision,
      ...(display ? { displayWindow: true as const } : {}),
    },
  });
}

function sequenceOf(record: MediaRecord): number | null {
  return record.type === MediaRecordType.FRAME ? record.header.sequence : null;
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
    clock?: { nowMs: number };
    handlers?: Partial<MediaHubOptions>;
  }) {
    const clock = options?.clock ?? { nowMs: 1_000 };
    const starts: Array<{
      stream: number;
      sessionId: string;
      surfaceId: string;
      maxLongSide?: number;
      minGeneration?: number;
    }> = [];
    const stops: Array<{ stream: number; sessionId: string; surfaceId: string }> = [];
    const posters: Array<{ sessionId: string; surfaceId: string; bytes: number }> = [];
    const posterDocuments: Array<string | null> = [];
    const producerOutbound: MediaRecord[] = [];
    let tabState: "live" | "asleep" | "starting" = options?.tabState ?? "starting";

    const hub = new MediaHub({
      now: () => clock.nowMs,
      ...(options?.warmLingerMs === undefined ? {} : { warmLingerMs: options.warmLingerMs }),
      ...(options?.maxWarmPerProducer === undefined
        ? {}
        : { maxWarmPerProducer: options.maxWarmPerProducer }),
      verifyUplinkTicket: (ticket) =>
        ({
          runnerId: "runner-1",
          module: "browser",
          auxiliaryStreamId: "aux-1",
          deploymentId: "dep_00000000-0000-4000-8000-000000000001",
          epoch: 1,
          audience: "opensteer-media-uplink",
          type: "opensteer.media.uplink-ticket",
          issuedAt: "2026-01-01T00:00:00.000Z",
          expiresAt: "2099-01-01T00:00:00.000Z",
          nonce: `nonce-0000000000000000-${ticket}`,
        }) as never,
      authorizeViewer: async ({ target }) =>
        target.kind === "browser"
          ? {
              allowed: true,
              targetKey: targetKeyOf(target.sessionId, target.surfaceId),
              producerId: "runner-1:browser",
              state: tabState,
              documentId: "doc-1",
            }
          : { allowed: false, reason: "Display not found", code: mediaCloseCodes.accessEnded },
      startProducer: async (req) => {
        if (req.target.kind !== "browser") throw new Error("Expected a browser target");
        starts.push({
          stream: req.stream,
          sessionId: req.target.sessionId,
          surfaceId: req.target.surfaceId,
          maxLongSide: req.maxLongSide,
          ...(req.minGeneration !== undefined ? { minGeneration: req.minGeneration } : {}),
        });
      },
      stopProducer: async (req) => {
        if (req.target.kind !== "browser") throw new Error("Expected a browser target");
        stops.push({
          stream: req.stream,
          sessionId: req.target.sessionId,
          surfaceId: req.target.surfaceId,
        });
      },
      onPoster: (p) => {
        if (p.target.kind !== "browser") throw new Error("Expected a browser target");
        posters.push({
          sessionId: p.target.sessionId,
          surfaceId: p.target.surfaceId,
          bytes: p.payload.byteLength,
        });
        posterDocuments.push(p.documentId);
      },
      ...options?.handlers,
    });

    const producerCloses: Array<{ code: number; reason: string }> = [];
    const producer = hub.attachLocalProducer("runner-1:browser", {
      send: (rec) => {
        producerOutbound.push(decodeMediaRecord(rec));
      },
      close: (code, reason) => {
        producerCloses.push({ code, reason });
      },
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
      producer.detach();
      await app.close();
    });

    const viewer = async () => {
      const ws = new WebSocket(wsUrl);
      cleanups.push(() => ws.close());
      // ws queues its automatic pong before emitting ping. Subscribe behind
      // that reply so the Hub measures the local link before we move the clock.
      await once(ws, "ping");
      return { ws, reader: makeSocketReader(ws) };
    };

    return {
      hub,
      wsUrl,
      starts,
      stops,
      posters,
      posterDocuments,
      producer,
      producerOutbound,
      producerCloses,
      viewer,
      setTabState: (s: "live" | "asleep" | "starting") => {
        tabState = s;
      },
      advance: (ms: number) => {
        clock.nowMs += ms;
      },
      ingest: (raw: Uint8Array) => producer.ingest(raw),
      /** The producer-bound records of `type` since `from`. */
      sent: (type: number, from = 0) => producerOutbound.slice(from).filter((r) => r.type === type),
    };
  }

  async function nativeHarness(asleep = false) {
    const aliases = new Map<string, MediaSubscriptionAttachment>();
    const startProducer = vi.fn(async () => {});
    const stopProducer = vi.fn(async () => {});
    const onPoster = vi.fn();
    const onProducerFailure = vi.fn();
    const requests: MediaViewerRequest[] = [];
    const h = await createHarness({
      warmLingerMs: 1,
      maxWarmPerProducer: 0,
      handlers: {
        authorizeViewer: async (input) => {
          requests.push(input);
          const { target } = input;
          if (target.kind !== "display") throw new Error("Expected a display target");
          const key = target.source.kind;
          return {
            allowed: true,
            targetKey: asleep ? "asleep-tab" : "one-window",
            producerId: asleep ? null : "runner-1:integrations",
            state: asleep ? "asleep" : "starting",
            ...(asleep ? { reason: "no-current-session" } : {}),
            warmPolicy: "provider",
            onAttached: (attachment) => aliases.set(key, attachment),
            onDetached: () => aliases.delete(key),
          };
        },
        startProducer,
        stopProducer,
        onPoster,
        onProducerFailure,
      },
    });
    const outbound: MediaRecord[] = [];
    const producer = h.hub.attachLocalProducer("runner-1:integrations", {
      send: (record) => outbound.push(decodeMediaRecord(record)),
      close: () => {},
    });
    const v = await h.viewer();
    function request(requestId: string, source: MediaDisplaySource) {
      v.ws.send(
        encodeControlRecord({
          type: MediaRecordType.SUBSCRIBE,
          stream: 0,
          body: {
            requestId,
            target: { kind: "display", source },
            mode: "watch",
            maxLongSide: 2048,
            viewLongSide: 1280,
          },
        }),
      );
    }
    return {
      ...h,
      v,
      request,
      aliases,
      producer,
      outbound,
      startProducer,
      stopProducer,
      onPoster,
      onProducerFailure,
      requests,
      sleep: () => {
        asleep = true;
      },
      wake: () => {
        asleep = false;
        h.hub.reauthorizeDisplays();
      },
    };
  }

  it("uses one pacer for aliases and gives each alias its own OPEN and CLOSE", async () => {
    const h = await nativeHarness();
    h.request("watch", { kind: "task-session", sessionId: "session", appKey: "app" });
    const first = await h.v.reader.nextRecord();
    expect(first).toMatchObject({ type: MediaRecordType.OPEN, body: { requestId: "watch" } });
    if (first.type !== MediaRecordType.OPEN) throw new Error("Expected OPEN");
    const stream = first.stream;
    await h.v.reader.nextRecord(); // starting
    h.request("tab", { kind: "tab", tabId: "tab" });
    expect(await h.v.reader.nextRecord()).toMatchObject({
      type: MediaRecordType.OPEN,
      stream,
      body: { requestId: "tab" },
    });
    expect(h.startProducer).toHaveBeenCalledOnce();
    h.producer.ingest(config(stream, 1, 1, true));
    h.producer.ingest(frame(stream, 1, 1, { key: true }));
    const initial: MediaRecord[] = [];
    while (!initial.some((r) => r.type === MediaRecordType.FRAME))
      initial.push(await h.v.reader.nextRecord());
    h.aliases.get("task-session")!.close("window-not-current", mediaCloseCodes.tryAgain);
    expect(await h.v.reader.nextRecord()).toMatchObject({
      type: MediaRecordType.CLOSE,
      stream,
      body: { requestId: "watch", code: 1013, tryAgain: true },
    });
    expect(initial.filter((r) => r.type === MediaRecordType.CONFIG)).toHaveLength(1);
    expect(h.outbound.filter((r) => r.type === MediaRecordType.ACK)).toHaveLength(1);
    h.v.ws.send(encodeAckRecord(stream, 1, 1));
    h.producer.ingest(frame(stream, 1, 2));
    expect(sequenceOf(await h.v.reader.nextRecord())).toBe(2);
    h.v.ws.send(
      encodeControlRecord({
        type: MediaRecordType.UNSUBSCRIBE,
        stream,
        body: { stream, requestId: "tab" },
      }),
    );
    await vi.waitFor(() => expect(h.aliases.has("tab")).toBe(false));
    expect(h.hub.streamCount).toBe(1);
    expect(h.stopProducer).not.toHaveBeenCalled();
  });

  it("purges protected pictures and requires a newer config and keyframe after protection", async () => {
    const h = await nativeHarness();
    h.request("watch", { kind: "task-session", sessionId: "session", appKey: "app" });
    const open = await h.v.reader.nextRecord();
    if (open.type !== MediaRecordType.OPEN) throw new Error("Expected OPEN");
    const { stream } = open;
    await h.v.reader.nextRecord();
    const poster = (epoch: number) =>
      encodePosterRecord(
        { mime: MediaPosterMime.JPEG, stream, epoch, width: 2, height: 2 },
        new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      );
    h.producer.ingest(config(stream, 8, 8, true));
    h.producer.ingest(frame(stream, 8, 1, { key: true }));
    while ((await h.v.reader.nextRecord()).type !== MediaRecordType.FRAME) {}
    h.producer.ingest(poster(8));
    expect(h.onPoster).toHaveBeenCalledOnce();
    h.producer.ingest(
      encodeControlRecord({
        type: MediaRecordType.STATE,
        stream,
        body: { state: "protected", epoch: 8, reason: "minimized" },
      }),
    );
    expect(await h.v.reader.nextRecord()).toMatchObject({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "protected", epoch: 8, reason: "minimized" },
    });
    h.advance(20_000);
    h.producer.ingest(config(stream, 8, 8, true));
    h.producer.ingest(poster(8));
    h.producer.ingest(frame(stream, 8, 2, { key: true }));
    h.producer.ingest(frame(stream, 9, 1, { key: true }));
    h.producer.ingest(config(stream, 9, 9, true));
    h.producer.ingest(frame(stream, 9, 2));
    h.producer.ingest(poster(9));
    h.producer.ingest(frame(stream, 9, 3, { key: true }));
    expect(await h.v.reader.nextRecord()).toMatchObject({
      type: MediaRecordType.STATE,
      body: { state: "starting", epoch: 9 },
    });
    expect(await h.v.reader.nextRecord()).toMatchObject({
      type: MediaRecordType.CONFIG,
      body: { epoch: 9 },
    });
    expect(await h.v.reader.nextRecord()).toMatchObject({
      type: MediaRecordType.STATE,
      body: { state: "live", epoch: 9 },
    });
    expect(sequenceOf(await h.v.reader.nextRecord())).toBe(3);
    expect(h.onPoster).toHaveBeenCalledOnce();
    expect(h.hub.streamCount).toBe(1);
  });

  it("reports native producer failure reasons and stops a closed capture", async () => {
    const h = await nativeHarness();
    h.request("tab", { kind: "tab", tabId: "tab" });
    const open = await h.v.reader.nextRecord();
    if (open.type !== MediaRecordType.OPEN) throw new Error("Expected OPEN");
    const { stream } = open;
    await h.v.reader.nextRecord();
    h.producer.ingest(
      encodeControlRecord({
        type: MediaRecordType.STATE,
        stream,
        body: { state: "failed", epoch: 0, reason: "encoder-failed" },
      }),
    );
    expect(await h.v.reader.nextRecord()).toMatchObject({
      type: MediaRecordType.STATE,
      body: { state: "failed", reason: "encoder-failed" },
    });
    expect(h.onProducerFailure).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ stream }),
      "encoder-failed",
      true,
    );
    h.producer.ingest(
      encodeControlRecord({
        type: MediaRecordType.CLOSE,
        stream,
        body: { reason: "window-closed" },
      }),
    );
    expect(await h.v.reader.nextRecord()).toMatchObject({
      type: MediaRecordType.CLOSE,
      body: { reason: "window-closed" },
    });
    expect(h.onProducerFailure).toHaveBeenCalledWith(
      expect.objectContaining({ stream }),
      "window-closed",
    );
    expect(h.stopProducer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stream }));
  });

  async function nativeCaptureHarness() {
    const clock = { nowMs: 1_000 };
    const f = fakeNativeMedia({ ownerId: userA, now: () => clock.nowMs });
    cleanups.push(() => f.provider.close());
    const tab = f.makeTab(windowId());
    f.current(tab.windowId);
    const h = await createHarness({
      clock,
      handlers: mediaRouter(
        () => {
          throw new Error("Expected a native display");
        },
        () => f.provider,
      ),
    });
    f.media.retireStream.mockImplementation(h.hub.retireStream.bind(h.hub));
    const producer = h.hub.attachLocalProducer(`${f.fence.runnerId}:integrations`, {
      send: () => undefined,
      close: () => undefined,
    });
    cleanups.push(() => producer.detach());
    const v = await h.viewer();
    async function openNative(requestId: string, source: MediaDisplaySource, viewer = v) {
      viewer.ws.send(
        encodeControlRecord({
          type: MediaRecordType.SUBSCRIBE,
          stream: 0,
          body: {
            requestId,
            target: { kind: "display", source },
            mode: "watch",
            maxLongSide: 2048,
            viewLongSide: 1280,
          },
        }),
      );
      const record = await viewer.reader.nextRecord();
      expect(record).toMatchObject({ type: MediaRecordType.OPEN, body: { requestId } });
      if (record.type !== MediaRecordType.OPEN) throw new Error("Expected OPEN");
      expect(await viewer.reader.nextRecord()).toMatchObject({
        type: MediaRecordType.STATE,
        body: { state: "starting" },
      });
      return record.stream;
    }
    return { f, h, v, tab, producer, openNative };
  }

  it("reopens a failed warm display on a fresh stream after its native slot drains", async () => {
    const { f, h, v, producer, openNative } = await nativeCaptureHarness();
    const first = await openNative("first", f.task);
    const oldCapture = f.starts()[0]!;
    v.ws.send(
      encodeControlRecord({
        type: MediaRecordType.UNSUBSCRIBE,
        stream: first,
        body: { stream: first, requestId: "first" },
      }),
    );
    await vi.waitFor(() =>
      expect(f.messages.at(-1)).toMatchObject({
        type: "host.integrations.media.demand",
        sources: [],
        warm: { sources: [f.task] },
      }),
    );
    producer.ingest(
      encodeControlRecord({
        type: MediaRecordType.STATE,
        stream: first,
        body: { state: "failed", epoch: 0, reason: "encoder-failed" },
      }),
    );
    expect(h.hub.streamCount).toBe(0);
    expect(f.messages.at(-1)).toMatchObject({
      type: "host.integrations.media.stop",
      streamId: oldCapture.streamId,
    });
    const second = await openNative("return", f.task);
    expect(second).not.toBe(first);
    expect(f.starts()).toHaveLength(1);

    f.provider.handleEvent(f.computerId, {
      ...f.fence,
      type: "runner.integrations.media.stopped",
      streamId: oldCapture.streamId,
    });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(f.starts()[1]).toMatchObject({ stream: second });
    expect(f.starts()[1]!.streamId).not.toBe(oldCapture.streamId);
    producer.ingest(config(second, 1, 1, true));
    producer.ingest(frame(second, 1, 1, { key: true }));
    expect(await v.reader.nextRecord()).toMatchObject({
      type: MediaRecordType.STATE,
      body: { state: "starting", epoch: 1 },
    });
    expect(await v.reader.nextRecord()).toMatchObject({ type: MediaRecordType.CONFIG });
    expect(await v.reader.nextRecord()).toMatchObject({
      type: MediaRecordType.STATE,
      body: { state: "live" },
    });
    expect(sequenceOf(await v.reader.nextRecord())).toBe(1);
  });

  it.each([
    { first: "state", reason: "capture-failed", tryAgain: false },
    { first: "state", reason: "encoder-failed", tryAgain: false },
    { first: "stopped", reason: "encoder-failed", tryAgain: false },
    { first: "state", reason: "capacity", tryAgain: true },
    { first: "stopped", reason: "capacity", tryAgain: true },
  ] as const)(
    "settles a native $reason failure when $first reaches the Hub first",
    async ({ first, reason, tryAgain }) => {
      const { f, h, v, tab, producer, openNative } = await nativeCaptureHarness();
      const stream = await openNative("owner", f.owner);
      const taskViewer = await h.viewer();
      const tabViewer = await h.viewer();
      expect(await openNative("task", f.task, taskViewer)).toBe(stream);
      expect(await openNative("tab", { kind: "tab", tabId: tab.id }, tabViewer)).toBe(stream);
      const viewers = [v, taskViewer, tabViewer];
      producer.ingest(
        encodeControlRecord({
          type: MediaRecordType.STATE,
          stream,
          body: { state: "protected", epoch: 7, reason: "minimized" },
        }),
      );
      for (const viewer of viewers) {
        expect(await viewer.reader.nextRecord()).toMatchObject({
          type: MediaRecordType.STATE,
          body: { state: "protected", epoch: 7 },
        });
      }

      const failed = encodeControlRecord({
        type: MediaRecordType.STATE,
        stream,
        body: { state: "failed", epoch: 7, reason },
      });
      const streamId = f.starts()[0]!.streamId;
      const stopped = () =>
        f.provider.handleEvent(f.computerId, {
          ...f.fence,
          type: "runner.integrations.media.stopped",
          streamId,
          reason,
        });
      if (first === "state") {
        producer.ingest(failed);
        stopped();
      } else {
        stopped();
        producer.ingest(failed);
      }
      for (const viewer of viewers) {
        expect(await viewer.reader.nextRecord()).toEqual({
          type: MediaRecordType.STATE,
          stream,
          body: { state: "failed", epoch: 7, reason },
        });
        expect(await viewer.reader.nextRecord()).toEqual({
          type: MediaRecordType.CLOSE,
          stream,
          body: { reason, tryAgain, ...(tryAgain ? { code: mediaCloseCodes.tryAgain } : {}) },
        });
      }
      f.provider.handleEvent(f.computerId, {
        ...f.fence,
        type: "runner.integrations.display.source-ended",
        display: "main",
        streamId,
        source: f.owner,
        reason: "owner-ended",
      });
      expect(f.endDisplaySource).toHaveBeenCalledExactlyOnceWith(f.owner, f.computerId, reason);
      expect(h.hub.streamCount).toBe(0);
      if (tryAgain) {
        const replacement = await openNative("task-retry", f.task, taskViewer);
        expect(replacement).not.toBe(stream);
        expect(f.starts()[1]).toMatchObject({ stream: replacement });
      }
    },
  );

  it("shares the native first-picture deadline between Hub sweeps and a slow retiring capture", async () => {
    const { f, h, v, producer, openNative } = await nativeCaptureHarness();
    const first = await openNative("first-owner", f.owner);
    const oldCapture = f.starts()[0]!;
    v.ws.send(
      encodeControlRecord({
        type: MediaRecordType.UNSUBSCRIBE,
        stream: first,
        body: { stream: first, requestId: "first-owner" },
      }),
    );
    await vi.waitFor(() =>
      expect(f.messages.at(-1)).toMatchObject({
        type: "host.integrations.media.demand",
        sources: [],
        warm: { sources: [f.owner] },
      }),
    );
    producer.ingest(
      encodeControlRecord({
        type: MediaRecordType.STATE,
        stream: first,
        body: { state: "failed", epoch: 0, reason: "encoder-failed" },
      }),
    );
    expect(h.hub.streamCount).toBe(0);

    const returning = await openNative("return-owner", f.owner);
    expect(f.starts()).toHaveLength(1);
    h.advance(3_500);
    h.hub.sweep();
    h.advance(11_500);
    h.hub.sweep();
    expect(f.endDisplaySource).not.toHaveBeenCalled();
    expect(h.hub.streamCount).toBe(1);
    expect(v.reader.drainInto([])).toEqual([]);

    h.advance(1_000);
    f.provider.handleEvent(f.computerId, {
      ...f.fence,
      type: "runner.integrations.media.stopped",
      streamId: oldCapture.streamId,
    });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(f.starts()[1]).toMatchObject({ stream: returning });
    producer.ingest(config(returning, 1, 1, true));
    producer.ingest(frame(returning, 1, 1, { key: true }));
    expect(await v.reader.nextRecord()).toMatchObject({
      type: MediaRecordType.STATE,
      body: { state: "starting", epoch: 1 },
    });
    expect(await v.reader.nextRecord()).toMatchObject({ type: MediaRecordType.CONFIG });
    expect(await v.reader.nextRecord()).toMatchObject({
      type: MediaRecordType.STATE,
      body: { state: "live" },
    });
    expect(sequenceOf(await v.reader.nextRecord())).toBe(1);
  });

  it("ends a native owner with capture-timeout once the shared first-picture deadline expires", async () => {
    const { f, h, v, openNative } = await nativeCaptureHarness();
    const stream = await openNative("stuck-owner", f.owner);
    h.advance(displayFirstFrameTimeoutMs - 1);
    h.hub.sweep();
    expect(f.endDisplaySource).not.toHaveBeenCalled();
    expect(h.hub.streamCount).toBe(1);

    h.advance(1);
    h.hub.sweep();
    expect(f.endDisplaySource).toHaveBeenCalledExactlyOnceWith(
      f.owner,
      f.computerId,
      "capture-timeout",
    );
    expect(await v.reader.nextRecord()).toEqual({
      type: MediaRecordType.CLOSE,
      stream,
      body: { reason: "capture-timeout", tryAgain: false },
    });
    expect(h.hub.streamCount).toBe(0);
  });

  it("publishes stop-receipt failures at the latest broadcast starting epoch before CONFIG or FRAME", async () => {
    const { f, h, v, producer, openNative } = await nativeCaptureHarness();
    const stream = await openNative("owner-starting", f.owner);
    const streamId = f.starts()[0]!.streamId;
    producer.ingest(
      encodeControlRecord({
        type: MediaRecordType.STATE,
        stream,
        body: { state: "starting", epoch: 7 },
      }),
    );
    expect(await v.reader.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "starting", epoch: 7 },
    });

    f.provider.handleEvent(f.computerId, {
      ...f.fence,
      type: "runner.integrations.media.stopped",
      streamId,
      reason: "encoder-failed",
    });
    expect(await v.reader.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "failed", epoch: 7, reason: "encoder-failed" },
    });
    expect(await v.reader.nextRecord()).toEqual({
      type: MediaRecordType.CLOSE,
      stream,
      body: { reason: "encoder-failed", tryAgain: false },
    });
    expect(f.endDisplaySource).toHaveBeenCalledExactlyOnceWith(
      f.owner,
      f.computerId,
      "encoder-failed",
    );
    expect(h.hub.streamCount).toBe(0);
  });

  it("drops late CONFIG and FRAME from epochs older than a published starting epoch while allowing the current epoch", async () => {
    const { f, h, v, openNative } = await nativeCaptureHarness();
    const producerOutbound: Uint8Array[] = [];
    const producer = h.hub.attachLocalProducer(`${f.fence.runnerId}:integrations`, {
      send: (raw) => producerOutbound.push(raw),
      close: () => undefined,
    });
    cleanups.push(() => producer.detach());

    const stream = await openNative("owner-epoch-guard", f.owner);
    producer.ingest(
      encodeControlRecord({
        type: MediaRecordType.STATE,
        stream,
        body: { state: "starting", epoch: 7 },
      }),
    );
    expect(await v.reader.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "starting", epoch: 7 },
    });

    producer.ingest(config(stream, 6, 6, true));
    producer.ingest(frame(stream, 6, 1, { key: true }));
    expect(v.reader.drainInto([])).toEqual([]);
    expect(producerOutbound.map((raw) => decodeMediaRecord(raw))).toContainEqual({
      type: MediaRecordType.ACK,
      stream,
      epoch: 6,
      sequence: 1,
    });

    // Epoch 6 did not clear the first-picture deadline, so sweeping past 3.5 s stays starting.
    h.advance(3_500);
    h.hub.sweep();
    expect(v.reader.drainInto([])).toEqual([]);

    producer.ingest(config(stream, 7, 7, true));
    producer.ingest(frame(stream, 7, 1, { key: true }));
    expect(await v.reader.nextRecord()).toMatchObject({
      type: MediaRecordType.CONFIG,
      stream,
      body: { epoch: 7 },
    });
    expect(await v.reader.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "live", epoch: 7 },
    });
    expect(sequenceOf(await v.reader.nextRecord())).toBe(1);
  });

  it("leaves native warm retention to the provider", async () => {
    const h = await nativeHarness();
    h.request("tab", { kind: "tab", tabId: "tab" });
    const open = await h.v.reader.nextRecord();
    if (open.type !== MediaRecordType.OPEN) throw new Error("Expected OPEN");
    const { stream } = open;
    await h.v.reader.nextRecord();
    h.aliases.get("tab")!.close("view-hidden", mediaCloseCodes.ended);
    expect(await h.v.reader.nextRecord()).toMatchObject({ type: MediaRecordType.CLOSE });
    h.advance(20_000);
    expect(h.hub.streamCount).toBe(1);
    expect(h.stopProducer).not.toHaveBeenCalled();
    h.hub.retireStream(stream, "warm-expired");
    expect(h.hub.streamCount).toBe(0);
    expect(h.stopProducer).toHaveBeenCalledOnce();
  });

  it("re-checks a live native alias against its stream's target and closes it retryably when that target is no longer current", async () => {
    const rechecks: Array<() => void> = [];
    const setInterval = globalThis.setInterval;
    const spy = vi.spyOn(globalThis, "setInterval").mockImplementation(((
      callback: () => void,
      ms?: number,
    ) => {
      if (ms === 5_000) rechecks.push(callback);
      return setInterval(callback, ms);
    }) as typeof globalThis.setInterval);
    cleanups.push(() => spy.mockRestore());
    const live = await nativeHarness();
    const sleeping = await nativeHarness(true);
    expect(rechecks).toHaveLength(2);
    const [liveRecheck, sleepingRecheck] = rechecks as [() => void, () => void];

    sleeping.request("tab", { kind: "tab", tabId: "tab" });
    await sleeping.v.reader.nextRecord(); // OPEN
    await sleeping.v.reader.nextRecord(); // asleep
    sleepingRecheck();
    await vi.waitFor(() => expect(sleeping.requests).toHaveLength(2));
    expect(sleeping.requests[1]).toMatchObject({ reauthorize: true });
    expect(sleeping.requests[1]).not.toHaveProperty("currentTargetKey");

    live.request("tab", { kind: "tab", tabId: "tab" });
    const open = await live.v.reader.nextRecord();
    if (open.type !== MediaRecordType.OPEN) throw new Error("Expected OPEN");
    await live.v.reader.nextRecord(); // starting
    liveRecheck();
    await vi.waitFor(() => expect(live.requests).toHaveLength(2));
    expect(live.requests[1]).toMatchObject({ reauthorize: true, currentTargetKey: "one-window" });
    // The re-check is answered (its hold released) and the alias stays: the next record on the
    // link is a new alias's OPEN, not a CLOSE.
    await vi.waitFor(() => expect(live.aliases.has("tab")).toBe(false));
    live.request("watch", { kind: "task-session", sessionId: "session", appKey: "app" });
    expect(await live.v.reader.nextRecord()).toMatchObject({
      type: MediaRecordType.OPEN,
      stream: open.stream,
      body: { requestId: "watch" },
    });

    live.sleep();
    liveRecheck();
    for (const requestId of ["tab", "watch"])
      expect(await live.v.reader.nextRecord()).toMatchObject({
        type: MediaRecordType.CLOSE,
        stream: open.stream,
        body: { requestId, reason: "window-not-current", code: 1013, tryAgain: true },
      });
  });

  it("promotes a sleeping native alias by request ID without starting or owing a sleeping picture", async () => {
    const h = await nativeHarness(true);
    h.request("tab", { kind: "tab", tabId: "tab" });
    const asleep = await h.v.reader.nextRecord();
    expect(asleep).toMatchObject({ type: MediaRecordType.OPEN, body: { requestId: "tab" } });
    expect(await h.v.reader.nextRecord()).toMatchObject({
      type: MediaRecordType.STATE,
      body: { state: "asleep", reason: "no-current-session" },
    });
    h.advance(20_000);
    expect(h.startProducer).not.toHaveBeenCalled();
    expect(h.outbound).toEqual([]);
    h.wake();
    const awake = await h.v.reader.nextRecord();
    expect(awake).toMatchObject({ type: MediaRecordType.OPEN, body: { requestId: "tab" } });
    if (awake.type !== MediaRecordType.OPEN || asleep.type !== MediaRecordType.OPEN)
      throw new Error("Expected OPEN");
    expect(awake.stream).not.toBe(asleep.stream);
    expect(await h.v.reader.nextRecord()).toMatchObject({
      type: MediaRecordType.STATE,
      stream: awake.stream,
      body: { state: "starting" },
    });
    expect(h.startProducer).toHaveBeenCalledOnce();
    expect(h.hub.streamCount).toBe(1);
  });

  /** Subscribes and reads OPEN + STATE starting; returns the stream handle. */
  async function openCold(
    v: { ws: WebSocket; reader: ReturnType<typeof makeSocketReader> },
    surfaceId: string,
    extra: { mode?: "control" | "watch"; maxLongSide?: number; viewLongSide?: number } = {},
  ): Promise<number> {
    subscribe(v.ws, {
      requestId: `req-${surfaceId}`,
      sessionId: "bsn_1",
      surfaceId,
      mode: extra.mode ?? "control",
      ...(extra.maxLongSide !== undefined ? { maxLongSide: extra.maxLongSide } : {}),
      ...(extra.viewLongSide !== undefined ? { viewLongSide: extra.viewLongSide } : {}),
    });
    const open = await v.reader.nextRecord();
    if (open.type !== MediaRecordType.OPEN) throw new Error("expected OPEN");
    expect(await v.reader.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream: open.stream,
      body: { state: "starting", epoch: 0 },
    });
    return open.stream;
  }

  it("joins with STATE and poster, then sends CONFIG immediately before the requested keyframe", async () => {
    const h = await createHarness();
    const v1 = await h.viewer();
    const stream = await openCold(v1, "tab_join");
    expect(h.starts).toEqual([
      { stream, sessionId: "bsn_1", surfaceId: "tab_join", maxLongSide: 2560 },
    ]);
    // A cold start owes the first picture already: no KEYREQ.
    expect(h.sent(MediaRecordType.KEYREQ)).toEqual([]);

    h.ingest(config(stream, 1));
    h.ingest(frame(stream, 1, 1, { key: true }));
    h.ingest(frame(stream, 1, 2));
    h.ingest(
      encodePosterRecord(
        { mime: MediaPosterMime.JPEG, stream, epoch: 1, width: 640, height: 400 },
        new Uint8Array([0xff, 0xd8, 0x11, 0xff, 0xd9]),
      ),
    );
    expect(await v1.reader.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "live", epoch: 1 },
    });
    expect((await v1.reader.nextRecord()).type).toBe(MediaRecordType.CONFIG);
    expect(sequenceOf(await v1.reader.nextRecord())).toBe(1);
    expect(sequenceOf(await v1.reader.nextRecord())).toBe(2);
    expect(h.sent(MediaRecordType.ACK).at(-1)).toEqual({
      type: MediaRecordType.ACK,
      stream,
      epoch: 1,
      sequence: 2,
    });
    // The poster feeds tab stills without reaching a viewer that already has frames.
    expect(h.posters).toEqual([{ sessionId: "bsn_1", surfaceId: "tab_join", bytes: 5 }]);

    // A second viewer joins the warm stream: STATE, poster, and the producer is asked
    // for one keyframe. Nothing is replayed.
    const keyReqsBefore = h.producerOutbound.length;
    const v2 = await h.viewer();
    subscribe(v2.ws, {
      requestId: "j-2",
      sessionId: "bsn_1",
      surfaceId: "tab_join",
      mode: "watch",
    });
    expect((await v2.reader.nextRecord()).type).toBe(MediaRecordType.OPEN);
    expect((await v2.reader.nextRecord()).type).toBe(MediaRecordType.STATE);
    expect((await v2.reader.nextRecord()).type).toBe(MediaRecordType.POSTER);
    expect(h.sent(MediaRecordType.KEYREQ, keyReqsBefore)).toEqual([
      { type: MediaRecordType.KEYREQ, stream, epoch: 1 },
    ]);
    expect(h.starts).toHaveLength(1);

    // Deltas still in flight from before the keyframe never reach the joiner.
    h.ingest(frame(stream, 1, 3));
    h.ingest(frame(stream, 1, 4, { key: true }));
    expect((await v2.reader.nextRecord()).type).toBe(MediaRecordType.CONFIG);
    expect(sequenceOf(await v2.reader.nextRecord())).toBe(4);
    expect(sequenceOf(await v1.reader.nextRecord())).toBe(3);
    expect(sequenceOf(await v1.reader.nextRecord())).toBe(4);

    // Both leave: the stream stays warm, then stops.
    v1.ws.send(
      encodeControlRecord({ type: MediaRecordType.UNSUBSCRIBE, stream, body: { stream } }),
    );
    v2.ws.send(
      encodeControlRecord({ type: MediaRecordType.UNSUBSCRIBE, stream, body: { stream } }),
    );
    await vi.waitFor(() => expect(h.hub.viewerCount).toBe(2));
    await vi.waitFor(() => {
      h.advance(1);
      h.hub.sweep();
      expect(h.stops).toHaveLength(0);
      expect(v1.ws.bufferedAmount + v2.ws.bufferedAmount).toBe(0);
    });

    // A returning viewer inside the linger window is a join: poster, KEYREQ, no restart.
    const keyReqsBeforeReturn = h.producerOutbound.length;
    subscribe(v1.ws, {
      requestId: "j-3",
      sessionId: "bsn_1",
      surfaceId: "tab_join",
      mode: "control",
    });
    expect((await v1.reader.nextRecord()).type).toBe(MediaRecordType.OPEN);
    await vi.waitFor(() => {
      h.advance(100);
      h.hub.sweep();
      expect(h.sent(MediaRecordType.KEYREQ, keyReqsBeforeReturn)).toHaveLength(1);
    });
    expect(h.starts).toHaveLength(1);
    v1.ws.send(
      encodeControlRecord({ type: MediaRecordType.UNSUBSCRIBE, stream, body: { stream } }),
    );
    await vi.waitFor(() => {
      h.advance(21_000);
      h.hub.sweep();
      expect(h.stops).toEqual([{ stream, sessionId: "bsn_1", surfaceId: "tab_join" }]);
    });
    expect(h.hub.streamCount).toBe(0);
  });

  it("never sends a joining viewer a delta before its first keyframe, whatever arrives first", async () => {
    const h = await createHarness();
    const v1 = await h.viewer();
    const stream = await openCold(v1, "tab_delta");

    // Deltas ahead of the first keyframe of a cold start reach nobody.
    h.ingest(frame(stream, 1, 1));
    h.ingest(frame(stream, 1, 2));
    h.ingest(frame(stream, 1, 3, { key: true }));
    expect((await v1.reader.nextRecord()).type).toBe(MediaRecordType.STATE);
    expect(sequenceOf(await v1.reader.nextRecord())).toBe(3);

    const v2 = await h.viewer();
    subscribe(v2.ws, {
      requestId: "d-2",
      sessionId: "bsn_1",
      surfaceId: "tab_delta",
      mode: "watch",
    });
    expect((await v2.reader.nextRecord()).type).toBe(MediaRecordType.OPEN);
    expect((await v2.reader.nextRecord()).type).toBe(MediaRecordType.STATE);
    for (let sequence = 4; sequence < 10; sequence += 1) h.ingest(frame(stream, 1, sequence));
    h.ingest(frame(stream, 1, 10, { key: true }));
    const first = await v2.reader.nextRecord();
    expect(first.type === MediaRecordType.FRAME && first.header.flags & MediaFrameFlags.KEY).toBe(
      MediaFrameFlags.KEY,
    );
    expect(sequenceOf(first)).toBe(10);
  });

  it("reports failed / no-picture to every viewer after 3.5 s without a picture, and live again on the next frame", async () => {
    const h = await createHarness();
    const v1 = await h.viewer();
    const v2 = await h.viewer();
    const stream = await openCold(v1, "tab_deadline");
    subscribe(v2.ws, {
      requestId: "dl-2",
      sessionId: "bsn_1",
      surfaceId: "tab_deadline",
      mode: "watch",
    });
    expect((await v2.reader.nextRecord()).type).toBe(MediaRecordType.OPEN);
    expect((await v2.reader.nextRecord()).type).toBe(MediaRecordType.STATE);

    h.advance(3_499);
    h.hub.sweep();
    h.advance(1);
    h.hub.sweep();
    const failed = {
      type: MediaRecordType.STATE,
      stream,
      body: { state: "failed", epoch: 0, reason: "no-picture" },
    };
    expect(await v1.reader.nextRecord()).toEqual(failed);
    expect(await v2.reader.nextRecord()).toEqual(failed);
    // Said once, and the producer is not restarted or asked again: its TabStream retries.
    h.advance(1_000);
    h.hub.sweep();
    expect(h.starts).toHaveLength(1);
    expect(h.sent(MediaRecordType.KEYREQ)).toEqual([]);

    h.ingest(frame(stream, (2 << 16) | 1, 1, { key: true }));
    const live = { type: MediaRecordType.STATE, stream, body: { state: "live", epoch: 0x20001 } };
    expect(await v1.reader.nextRecord()).toEqual(live);
    expect(await v2.reader.nextRecord()).toEqual(live);
    expect(sequenceOf(await v1.reader.nextRecord())).toBe(1);
    expect(sequenceOf(await v2.reader.nextRecord())).toBe(1);

    // A join on a live stream owes a picture too, and a joiner sees `failed` if it never comes.
    const v3 = await h.viewer();
    subscribe(v3.ws, {
      requestId: "dl-3",
      sessionId: "bsn_1",
      surfaceId: "tab_deadline",
      mode: "watch",
    });
    expect((await v3.reader.nextRecord()).type).toBe(MediaRecordType.OPEN);
    expect((await v3.reader.nextRecord()).type).toBe(MediaRecordType.STATE);
    await vi.waitFor(() => expect(h.sent(MediaRecordType.KEYREQ)).toHaveLength(1));
    h.advance(3_500);
    h.hub.sweep();
    expect((await v3.reader.nextRecord()).type).toBe(MediaRecordType.STATE);

    // Long past the TabStream's own retries the producer is presumed gone: the stream ends
    // retryably and viewers subscribe again onto a fresh one.
    h.advance(11_500);
    h.hub.sweep();
    const closed = await v3.reader.nextRecord();
    expect(closed).toEqual({
      type: MediaRecordType.CLOSE,
      stream,
      body: { reason: "no-picture", code: mediaCloseCodes.tryAgain, tryAgain: true },
    });
    expect(h.stops).toHaveLength(1);
  });

  it("skips a slow viewer to the newest keyframe without affecting a fast one, and closes one that stays stuck", async () => {
    const h = await createHarness();
    const fast = await h.viewer();
    const slow = await h.viewer();
    const stream = await openCold(fast, "tab_pace");
    subscribe(slow.ws, {
      requestId: "p-2",
      sessionId: "bsn_1",
      surfaceId: "tab_pace",
      mode: "watch",
    });
    expect((await slow.reader.nextRecord()).type).toBe(MediaRecordType.OPEN);
    expect((await slow.reader.nextRecord()).type).toBe(MediaRecordType.STATE);

    // Six 20 kB frames fill a viewer's 128 KiB of unmeasured credit; a seventh does not fit.
    const bytes = 20_000;
    h.ingest(frame(stream, 1, 1, { key: true, bytes }));
    expect((await fast.reader.nextRecord()).type).toBe(MediaRecordType.STATE);
    expect((await slow.reader.nextRecord()).type).toBe(MediaRecordType.STATE);
    const fastSeen: number[] = [];
    const slowSeen: number[] = [];
    fastSeen.push(sequenceOf(await fast.reader.nextRecord())!);
    slowSeen.push(sequenceOf(await slow.reader.nextRecord())!);
    fast.ws.send(encodeAckRecord(stream, 1, 1));

    // The slow viewer acknowledges nothing; the fast one acknowledges every frame.
    for (let sequence = 2; sequence <= 12; sequence += 1) {
      h.advance(16);
      h.ingest(frame(stream, 1, sequence, { bytes }));
      fastSeen.push(sequenceOf(await fast.reader.nextRecord())!);
      fast.ws.send(encodeAckRecord(stream, 1, sequence));
    }
    expect(fastSeen).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const slowFrames: MediaRecord[] = [];
    await vi.waitFor(() =>
      expect(slow.reader.drainInto(slowFrames).map(sequenceOf)).toEqual([2, 3, 4, 5, 6]),
    );

    // Once it drains, the Host asks for one keyframe and the slow viewer resumes there.
    const keyReqsBefore = h.producerOutbound.length;
    slow.ws.send(encodeAckRecord(stream, 1, 6));
    await vi.waitFor(() => expect(h.sent(MediaRecordType.KEYREQ, keyReqsBefore)).toHaveLength(1));
    h.ingest(frame(stream, 1, 13, { bytes }));
    h.ingest(frame(stream, 1, 14, { key: true, bytes }));
    expect(sequenceOf(await fast.reader.nextRecord())).toBe(13);
    expect(sequenceOf(await fast.reader.nextRecord())).toBe(14);
    expect(sequenceOf(await slow.reader.nextRecord())).toBe(14);

    // A viewer that never acknowledges again is closed and reconnects; the fast one stays.
    fast.ws.send(encodeAckRecord(stream, 1, 14));
    for (let sequence = 15; sequence <= 22; sequence += 1) {
      h.advance(16);
      h.ingest(frame(stream, 1, sequence, { bytes }));
      expect(sequenceOf(await fast.reader.nextRecord())).toBe(sequence);
      fast.ws.send(encodeAckRecord(stream, 1, sequence));
    }
    h.advance(15_000);
    h.hub.sweep();
    const slowRecords: MediaRecord[] = [];
    await vi.waitFor(() =>
      expect(
        slow.reader.drainInto(slowRecords).filter((r) => r.type === MediaRecordType.CLOSE),
      ).toEqual([
        {
          type: MediaRecordType.CLOSE,
          stream,
          body: { reason: "slow-viewer", code: mediaCloseCodes.tryAgain, tryAgain: true },
        },
      ]),
    );
    expect(fast.ws.readyState).toBe(WebSocket.OPEN);
    expect(h.hub.streamCount).toBe(1);
  });

  async function subscribeControlled(
    viewer: ReturnType<typeof controlledViewer>,
    surfaceId: string,
    mode: "control" | "watch" = "control",
    viewLongSide = 2560,
    maxLongSide = 2560,
  ) {
    viewer.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: surfaceId,
          mode,
          maxLongSide,
          viewLongSide,
          target: { kind: "browser", sessionId: "bsn_1", surfaceId },
        },
      }),
    );
    const opened = () =>
      viewer.received.find(
        (r) => r.type === MediaRecordType.OPEN && r.body.requestId === surfaceId,
      );
    await vi.waitFor(() => expect(opened()).toBeDefined());
    const record = opened()!;
    if (record.type !== MediaRecordType.OPEN) throw new Error("Missing OPEN");
    return record.stream;
  }

  it("starts at the current view size on wake and reconnect", async () => {
    const h = await createHarness({ tabState: "asleep" });
    const v = controlledViewer(h.hub);
    const stream = await subscribeControlled(v, "wake-size", "control", 640);
    h.hub.notifyTargetAwake("bsn_1", "wake-size");
    const wake = h.starts.at(-1)?.maxLongSide;
    h.producer.detach();
    v.send(encodeRateRecord({ stream, maxLongSide: 480, maxFps: 60, maxBitrateBps: 0 }));
    h.hub.attachLocalProducer("runner-1:browser", { send: () => {}, close: () => {} });
    expect([wake, h.starts.at(-1)?.maxLongSide]).toEqual([640, 480]);
  });

  it("backs off an overdue pacer deadline that a sweep cannot clear", async () => {
    const h = await createHarness();
    const v = controlledViewer(h.hub);
    const stream = await subscribeControlled(v, "overdue");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const deadline = vi.spyOn(ViewerStreamPacer.prototype, "nextSweepAt").mockReturnValue(0);
    try {
      const sweep = vi.spyOn(h.hub, "sweep");
      h.ingest(frame(stream, 1, 1, { key: true }));
      vi.advanceTimersByTime(100);
      expect(sweep).toHaveBeenCalledOnce();
    } finally {
      deadline.mockRestore();
      h.hub.close();
      vi.useRealTimers();
    }
  });

  it("matches the 100 ms sweep through randomized picture, dialog and sleep transitions", async () => {
    const old = await createHarness({ handlers: { now: () => Date.now() } });
    const next = await createHarness({ handlers: { now: () => Date.now() } });
    const manual = old.hub.sweep.bind(old.hub);
    vi.spyOn(old.hub, "sweep").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const peers = [old, next].map((h) => ({ h, viewer: controlledViewer(h.hub) }));
      await Promise.all(peers.map(({ viewer }) => subscribeControlled(viewer, "random")));
      const stream = next.starts[0]!.stream;
      const actions = ({ h, viewer }: (typeof peers)[number]) => [
        h.starts,
        h.stops,
        h.producerOutbound,
        viewer.received,
      ];
      let seed = 60;
      for (let step = 0; step < 30; step++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        for (const { h, viewer } of peers) {
          const args = ["bsn_1", "random"] as const;
          h.hub.notifyTargetAsleep(...args);
          h.hub.notifyTargetAwake(...args);
          h.hub.notifyTargetDialog(...args, seed % 4 === 0);
          if (seed % 3 === 0) {
            const epoch = h.starts.at(-1)!.minGeneration! * 65536 + 1;
            h.ingest(frame(stream, epoch, 1, { key: true }));
            viewer.send(encodeAckRecord(stream, epoch, 1));
            if (seed % 2) viewer.send(encodeKeyReqRecord(stream, epoch));
          }
        }
        const gap = 100 + (seed % 6000);
        for (let ms = 0; ms < gap; ms += 100) {
          vi.advanceTimersByTime(100);
          manual();
          // At each legacy tick both must have produced the same actions in the last 100 ms.
          for (const [i, list] of actions(peers[0]!).entries()) {
            expect(actions(peers[1]!)[i]!.length).toBe(list.length);
          }
        }
        expect(actions(peers[1]!)).toEqual(actions(peers[0]!));
      }
      for (const { h } of peers) h.hub.notifyTargetAsleep("bsn_1", "random");
      const sweep = vi.spyOn(next.hub, "sweep");
      vi.advanceTimersByTime(3_600_000);
      expect(sweep).not.toHaveBeenCalled();
    } finally {
      old.hub.close();
      next.hub.close();
      vi.useRealTimers();
    }
  });

  it("pairs browser CONFIG only with an admitted key across superseded and blocked epochs", async () => {
    const h = await createHarness();
    const viewer = controlledViewer(h.hub);
    const stream = await subscribeControlled(viewer, "resize");
    const pictures = () =>
      viewer.received.filter(
        (r) => r.type === MediaRecordType.FRAME || r.type === MediaRecordType.CONFIG,
      );
    h.ingest(config(stream, 1));
    h.ingest(frame(stream, 1, 1));
    h.ingest(config(stream, 2));
    expect(pictures()).toEqual([]);
    h.ingest(frame(stream, 2, 1, { key: true, bytes: 200_000 }));
    for (const epoch of [3, 4]) {
      h.ingest(config(stream, epoch));
      h.ingest(frame(stream, epoch, 1, { key: true, bytes: 200_000 }));
    }
    expect(pictures()).toMatchObject([
      { type: MediaRecordType.CONFIG, body: { epoch: 2 } },
      { type: MediaRecordType.FRAME, header: { epoch: 2, sequence: 1 } },
    ]);
    h.advance(80);
    viewer.send(encodeAckRecord(stream, 2, 1));
    expect(h.sent(MediaRecordType.KEYREQ)).toMatchObject([{ epoch: 4 }]);
    h.ingest(frame(stream, 4, 2));
    h.ingest(frame(stream, 4, 3, { key: true }));
    h.ingest(frame(stream, 4, 4));
    expect(pictures().slice(2)).toMatchObject([
      { type: MediaRecordType.CONFIG, body: { epoch: 4 } },
      { type: MediaRecordType.FRAME, header: { epoch: 4, sequence: 3 } },
      { type: MediaRecordType.FRAME, header: { epoch: 4, sequence: 4 } },
    ]);
    viewer.close();
  });

  it("lets a protected stream resume without waiting on an old picture's ACK", async () => {
    const h = await createHarness();
    const viewer = controlledViewer(h.hub);
    const stream = await subscribeControlled(viewer, "protected");
    h.ingest(config(stream, 1));
    h.ingest(frame(stream, 1, 1, { key: true, bytes: 200_000 }));
    h.ingest(
      encodeControlRecord({
        type: MediaRecordType.STATE,
        stream,
        body: { state: "protected", epoch: 1, reason: "screen-locked" },
      }),
    );
    h.advance(2_000);
    h.ingest(config(stream, 2));
    h.ingest(frame(stream, 2, 1, { key: true, bytes: 200_000 }));
    expect(viewer.received.slice(-2)).toMatchObject([
      { type: MediaRecordType.CONFIG, body: { epoch: 2 } },
      { type: MediaRecordType.FRAME, header: { epoch: 2 } },
    ]);
    viewer.close();
  });

  it("bounds diagnostic history, throttles epoch bursts and emits a detached teardown summary", async () => {
    const onLog = vi.fn();
    const h = await createHarness({ handlers: { onLog } });
    const viewer = controlledViewer(h.hub);
    const stream = await subscribeControlled(viewer, "history");
    const snapshot = () => h.hub.streamDiagnostics("bsn_1", "history");
    h.ingest(config(stream, 1));
    h.ingest(config(stream, 2));
    const early = snapshot()!;
    expect(early.events[1]).toMatchObject({
      type: "epoch",
      previousEpoch: 1,
      epoch: 2,
      width: 1280,
      height: 800,
    });
    h.advance(5_001);
    h.ingest(config(stream, 3));
    h.ingest(config(stream, 4));
    expect(onLog).not.toHaveBeenCalled();
    for (let epoch = 5; epoch <= 70; epoch++) h.ingest(config(stream, epoch));
    expect(onLog).toHaveBeenCalledExactlyOnceWith(
      "media.stream.diagnostics",
      expect.objectContaining({ stream, trigger: "epochs" }),
    );
    expect(early.events).toHaveLength(2);
    const latest = snapshot()!;
    expect(latest.events).toHaveLength(64);
    expect(latest.events[0]).toMatchObject({ epoch: 7 });
    expect(latest.events.at(-1)).toMatchObject({ epoch: 70 });
    Object.assign(latest.events[0]!, { epoch: -1 });
    expect(snapshot()!.events[0]).toMatchObject({ epoch: 7 });
    h.hub.notifyTargetClosed("bsn_1", "history");
    expect(snapshot()).toBeNull();
    expect(onLog).toHaveBeenCalledTimes(2);
    expect(onLog).toHaveBeenLastCalledWith(
      "media.stream.diagnostics",
      expect.objectContaining({ stream, trigger: "teardown", reason: "tab-closed" }),
    );
    viewer.close();
  });

  it("counts IDR payload, pacing refusals and recovery cycles without logging ordinary frames", async () => {
    const onLog = vi.fn();
    const h = await createHarness({ handlers: { onLog } });
    const viewer = controlledViewer(h.hub);
    const stream = await subscribeControlled(viewer, "diagnose");
    const snapshot = () => h.hub.streamDiagnostics("bsn_1", "diagnose")!;
    h.ingest(frame(stream, 1, 1, { key: true, bytes: 200_000 }));
    h.ingest(frame(stream, 1, 2, { bytes: 40_000 }));
    h.ingest(frame(stream, 1, 3));
    h.ingest(frame(stream, 1, 4, { width: 3000 }));
    h.advance(80);
    viewer.send(encodeAckRecord(stream, 1, 1));
    expect(snapshot()).toMatchObject({
      idrCount: 1,
      idrBytes: 200_000,
      idrBytesPerPixel: 200_000 / (1280 * 800),
      denied: {
        "waiting-for-key": 1,
        "credit-exhausted": 1,
        "exceeds-max-long-side": 1,
        congested: 0,
      },
      events: [{ type: "epoch" }, { type: "KEYREQ", reason: "pacer-ready" }],
    });
    viewer.buffer(1_000_000);
    for (let seq = 5; seq <= 7; seq++) {
      h.advance(300);
      h.ingest(frame(stream, 1, seq, { key: true }));
    }
    expect(onLog).not.toHaveBeenCalled();
    h.ingest(frame(stream, 1, 8, { key: true }));
    expect(onLog).toHaveBeenCalledExactlyOnceWith(
      "media.stream.diagnostics",
      expect.objectContaining({ stream, trigger: "pacer-skips", pacerSkipCycles: 4 }),
    );
    viewer.buffer(0);
    h.ingest(frame(stream, 1, 9, { key: true }));
    expect(snapshot().denied.congested).toBe(4);
    const before = snapshot().events;
    h.ingest(frame(stream, 1, 10));
    expect(snapshot().events).toEqual(before);
    expect(onLog).toHaveBeenCalledTimes(1);
    viewer.close();
  });

  it("forwards decoder retries without moving either picture deadline", async () => {
    const h = await createHarness();
    const viewer = controlledViewer(h.hub);
    const stream = await subscribeControlled(viewer, "retry");
    h.ingest(frame(stream, 1, 1, { key: true }));
    const retry = () => viewer.send(encodeKeyReqRecord(stream, 1));
    retry();
    h.advance(1499);
    retry();
    expect(h.sent(MediaRecordType.KEYREQ)).toHaveLength(1);
    h.advance(1);
    retry();
    expect(h.sent(MediaRecordType.KEYREQ)).toHaveLength(2);
    h.advance(2000);
    h.hub.sweep();
    expect(viewer.received.at(-1)).toMatchObject({
      body: { state: "failed", reason: "no-picture" },
    });
    h.advance(11_500);
    h.hub.sweep();
    expect(viewer.received.at(-1)).toMatchObject({
      type: MediaRecordType.CLOSE,
      body: { reason: "no-picture" },
    });
    viewer.close();
  });

  it("flushes a coalesced request at 300 ms on the shared timer and cancels it on shutdown", async () => {
    const h = await createHarness();
    const viewer = controlledViewer(h.hub);
    const other = controlledViewer(h.hub);
    const stream = await subscribeControlled(viewer, "timer");
    await subscribeControlled(other, "timer");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      h.ingest(frame(stream, 1, 1, { key: true }));
      vi.advanceTimersByTime(1);
      viewer.send(encodeKeyReqRecord(stream, 1));
      h.advance(80);
      other.send(encodeKeyReqRecord(stream, 1));
      h.advance(219);
      vi.advanceTimersByTime(219);
      expect(h.sent(MediaRecordType.KEYREQ)).toHaveLength(1);
      h.advance(1);
      vi.advanceTimersByTime(1);
      expect(h.sent(MediaRecordType.KEYREQ)).toHaveLength(2);
      expect(h.hub.streamDiagnostics("bsn_1", "timer")!.events.slice(-2)).toMatchObject([
        { type: "KEYREQ", reason: "viewer-keyreq", atMs: 1_000 },
        { type: "KEYREQ", reason: "viewer-keyreq", atMs: 1_300 },
      ]);
      h.ingest(frame(stream, 1, 2, { key: true }));
      viewer.send(encodeKeyReqRecord(stream, 1));
      expect(vi.getTimerCount()).toBe(1);
      h.hub.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("promotes a controller before first input and samples RTT during continuous delivery", async () => {
    const h = await createHarness();
    const watch = controlledViewer(h.hub, userB);
    const stream = await subscribeControlled(watch, "priority", "watch");
    const control = controlledViewer(h.hub);
    control.pong();
    await subscribeControlled(control, "priority");
    const rate = () => h.sent(MediaRecordType.RATE).at(-1);
    expect(rate()).toMatchObject({ maxBitrateBps: 18_000_000 });
    h.advance(2_000);
    for (let seq = 1; seq <= 3; seq++) h.ingest(frame(stream, 1, seq, { key: seq === 1 }));
    control.send(encodeAckRecord(stream, 1, 1));
    control.send(encodeAckRecord(stream, 1, 2));
    expect(control.pings()).toBe(2);
    control.close();
    expect(rate()).toMatchObject({ maxBitrateBps: 2_500_000 });
    watch.close();
  });

  it("charges each large key to its own stream while two keys are being written", async () => {
    const h = await createHarness();
    const viewer = controlledViewer(h.hub);
    const a = await subscribeControlled(viewer, "a");
    const b = await subscribeControlled(viewer, "b");
    const c = await subscribeControlled(viewer, "c");
    h.ingest(frame(a, 1, 1, { key: true, bytes: 200_000 }));
    viewer.buffer(200_000);
    h.ingest(frame(b, 1, 1, { key: true, bytes: 200_000 }));
    viewer.buffer(400_000);
    h.ingest(frame(c, 1, 1, { key: true }));
    h.ingest(frame(a, 1, 2));
    expect(viewer.received.filter((r) => r.type === MediaRecordType.FRAME).map(sequenceOf)).toEqual(
      [1, 1, 1],
    );
    expect(viewer.received.at(-1)).toMatchObject({ header: { stream: c } });
    viewer.close();
  });

  it("normalizes H.264 SPS once for all viewers and forwards compliant records by reference", async () => {
    const h = await createHarness();
    const a = controlledViewer(h.hub);
    const b = controlledViewer(h.hub);
    const stream = await subscribeControlled(a, "sps");
    await subscribeControlled(b, "sps");
    const payload = Buffer.from(
      "0000000127420028ab300be0fbcb320000000128ce3c80000000016501",
      "hex",
    );
    const patched = normalizeH264ZeroReorder(payload);
    expect(patched).not.toBe(payload);
    for (const [index, data] of [payload, patched].entries()) {
      const record = encodeFrameRecord(
        readFrameHeader(frame(stream, 1, index + 1, { key: true })),
        data,
      );
      h.ingest(record);
      const first = a.received.at(-1)!;
      const second = b.received.at(-1)!;
      if (first.type !== MediaRecordType.FRAME || second.type !== MediaRecordType.FRAME)
        throw new Error("Missing frame");
      expect(new Uint8Array(first.payload.buffer)).toEqual(
        encodeFrameRecord(readFrameHeader(record), patched),
      );
      expect(second.payload.buffer).toBe(first.payload.buffer);
      if (index) expect(first.payload.buffer).toBe(record.buffer);
    }
    a.close();
    b.close();
  });

  it("shares socket credit across streams and reserves room for control during a large key write", async () => {
    const h = await createHarness();
    const viewer = controlledViewer(h.hub);
    for (const mode of ["control", "watch"] as const) {
      viewer.send(
        encodeControlRecord({
          type: MediaRecordType.SUBSCRIBE,
          stream: 0,
          body: {
            requestId: mode,
            mode,
            maxLongSide: 1920,
            viewLongSide: 1920,
            target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_" + mode },
          },
        }),
      );
    }
    await vi.waitFor(() => expect(h.starts).toHaveLength(2));
    const control = h.starts[0]!.stream;
    const watch = h.starts[1]!.stream;
    const sent = (stream: number) =>
      viewer.received
        .filter(
          (record) => record.type === MediaRecordType.FRAME && record.header.stream === stream,
        )
        .map(sequenceOf);
    h.ingest(frame(control, 1, 1, { key: true }));
    h.ingest(frame(watch, 1, 1, { key: true, bytes: 200 * 1024 }));
    viewer.buffer(200 * 1024);
    h.ingest(frame(control, 1, 2));
    expect(sent(control)).toEqual([1, 2]);
    viewer.buffer(0);
    // Two 2.5 Mbps streams share 156,250 bytes. Watch yields first.
    viewer.buffer(130_000);
    h.ingest(frame(watch, 1, 2));
    h.ingest(frame(control, 1, 3));
    expect(sent(watch)).toEqual([1]);
    expect(sent(control)).toEqual([1, 2, 3]);
    viewer.buffer(200 * 1024);
    h.ingest(frame(control, 1, 4));
    expect(sent(control)).toEqual([1, 2, 3]);
    viewer.close();
  });

  it("idles a browser after its last viewer and restores cadence on a warm return", async () => {
    const h = await createHarness();
    const viewer = controlledViewer(h.hub);
    const join = () =>
      viewer.send(
        encodeControlRecord({
          type: MediaRecordType.SUBSCRIBE,
          stream: 0,
          body: {
            requestId: "view",
            mode: "control",
            maxLongSide: 1920,
            viewLongSide: 1920,
            target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_idle" },
          },
        }),
      );
    join();
    await vi.waitFor(() => expect(h.starts).toHaveLength(1));
    const stream = h.starts[0]!.stream;
    h.ingest(frame(stream, 1, 1, { key: true }));
    viewer.send(
      encodeControlRecord({ type: MediaRecordType.UNSUBSCRIBE, stream, body: { stream } }),
    );
    expect(h.sent(MediaRecordType.RATE).at(-1)).toMatchObject({ maxFps: 1 });
    h.ingest(config(stream, 2));
    h.advance(4_000);
    h.hub.sweep();
    join();
    await vi.waitFor(() =>
      expect(h.sent(MediaRecordType.RATE).at(-1)).toMatchObject({ maxFps: 60 }),
    );
    expect(h.sent(MediaRecordType.KEYREQ)).toHaveLength(1);
    expect(h.starts).toHaveLength(1);
    viewer.close();
    h.advance(14_999);
    h.hub.sweep();
    expect(h.stops).toHaveLength(0);
    h.advance(1);
    h.hub.sweep();
    expect(h.stops).toHaveLength(1);
  });

  it("keeps a viewer's frames flowing across a round trip, never skipping to a keyframe", async () => {
    const h = await createHarness();
    const viewer = await h.viewer();
    const stream = await openCold(viewer, "tab_round_trip");

    // A keyframe and seven deltas at 60 fps, all before the first ACK.
    h.ingest(frame(stream, 1, 1, { key: true }));
    expect((await viewer.reader.nextRecord()).type).toBe(MediaRecordType.STATE);
    const seen = [sequenceOf(await viewer.reader.nextRecord())];
    for (let sequence = 2; sequence <= 8; sequence += 1) {
      h.advance(16);
      h.ingest(frame(stream, 1, sequence));
      seen.push(sequenceOf(await viewer.reader.nextRecord()));
    }
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    // A viewer that had skipped would now wait for a keyframe; this one takes the next delta.
    viewer.ws.send(encodeAckRecord(stream, 1, 8));
    h.advance(16);
    h.ingest(frame(stream, 1, 9));
    expect(sequenceOf(await viewer.reader.nextRecord())).toBe(9);
  });

  it("never samples browser frames as posters or replays posters across navigation or protection", async () => {
    let documentId = "doc-1";
    const h = await createHarness({
      handlers: {
        authorizeViewer: async () => ({
          allowed: true,
          targetKey: targetKeyOf("bsn_1", "poster"),
          producerId: "runner-1:browser",
          state: "starting",
          documentId,
        }),
      },
    });
    const viewer = controlledViewer(h.hub);
    const stream = await subscribeControlled(viewer, "poster");
    const jpeg = (epoch: number, sequence: number) =>
      frame(stream, epoch, sequence, { key: true, codec: MediaCodec.JPEG, bytes: 100 * sequence });
    const poster = (epoch: number) =>
      encodePosterRecord(
        { mime: MediaPosterMime.JPEG, stream, epoch, width: 320, height: 200 },
        new Uint8Array(40),
      );
    h.ingest(jpeg(2, 1));
    h.ingest(jpeg(2, 2));
    h.ingest(poster(2));
    h.advance(1_000);
    h.hub.sweep();
    expect(h.posters.map((p) => p.bytes)).toEqual([40]);
    documentId = "doc-2";
    h.hub.setTargetDocument("bsn_1", "poster", documentId);
    h.ingest(poster(1));
    h.ingest(poster(2));
    const late = controlledViewer(h.hub);
    expect(await subscribeControlled(late, "poster")).toBe(stream);
    expect(late.received.some((record) => record.type === MediaRecordType.POSTER)).toBe(false);
    late.close();
    h.ingest(jpeg(2, 3));
    h.ingest(
      encodeControlRecord({
        type: MediaRecordType.STATE,
        stream,
        body: { state: "protected", epoch: 2, reason: "screen-locked" },
      }),
    );
    h.ingest(poster(2));
    h.ingest(jpeg(2, 4));
    expect(viewer.received.at(-1)).toMatchObject({ body: { state: "protected" } });
    expect(h.posters.map((p) => p.bytes)).toEqual([40]);
    // Reconnecting is not proof the page can be shown. Wait for a fresh keyframe.
    const replacement = h.hub.attachLocalProducer("runner-1:browser", {
      send: () => {},
      close: () => {},
    });
    const nextEpoch = (2 << 16) | 1;
    replacement.ingest(poster(nextEpoch));
    expect(h.posters.map((p) => p.bytes)).toEqual([40]);
    replacement.ingest(jpeg(nextEpoch, 1));
    h.hub.notifyTargetAsleep("bsn_1", "poster");
    replacement.ingest(poster(nextEpoch));
    expect(h.posters.map((p) => p.bytes)).toEqual([40]);
    expect(h.posterDocuments).toEqual(["doc-1"]);
    viewer.close();
    replacement.detach();
  });

  it("holds the picture deadline while a dialog is open on the tab, and restarts it in full after", async () => {
    const h = await createHarness();
    const v1 = await h.viewer();
    const stream = await openCold(v1, "tab_dialog");
    const failed = {
      type: MediaRecordType.STATE,
      stream,
      body: { state: "failed", epoch: 0, reason: "no-picture" },
    };
    h.advance(3_500);
    h.hub.sweep();
    expect(await v1.reader.nextRecord()).toEqual(failed);

    // The page shows a dialog: no picture is owed until it is answered, and `failed` is taken back.
    h.hub.notifyTargetDialog("bsn_1", "tab_dialog", true);
    expect(await v1.reader.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "starting", epoch: 0 },
    });
    h.advance(60_000);
    h.hub.sweep();
    expect(h.stops).toEqual([]);
    expect(h.starts).toHaveLength(1);

    // Answered: a full deadline from now.
    h.hub.notifyTargetDialog("bsn_1", "tab_dialog", false);
    h.advance(3_499);
    h.hub.sweep();
    // A viewer joining now still hears `starting`.
    const v2 = await h.viewer();
    expect(await openCold(v2, "tab_dialog")).toBe(stream);
    h.advance(1);
    h.hub.sweep();
    expect(await v1.reader.nextRecord()).toEqual(failed);
    expect(await v2.reader.nextRecord()).toEqual(failed);
  });

  it("owes a viewer who returns to a warm stream a picture afresh, never the failure before", async () => {
    const h = await createHarness();
    const v1 = await h.viewer();
    const stream = await openCold(v1, "tab_return");
    h.advance(3_500);
    h.hub.sweep();
    expect(await v1.reader.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "failed", epoch: 0, reason: "no-picture" },
    });
    // The viewer leaves: the stream lingers warm.
    v1.ws.close();
    await vi.waitFor(() => expect(h.hub.viewerCount).toBe(0));
    h.advance(1_000);
    h.hub.sweep();
    expect(h.hub.streamCount).toBe(1);

    // A viewer that comes back is starting, with a deadline of its own.
    const v2 = await h.viewer();
    expect(await openCold(v2, "tab_return")).toBe(stream);
    h.advance(3_499);
    h.hub.sweep();
    h.advance(1);
    h.hub.sweep();
    expect(await v2.reader.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "failed", epoch: 0, reason: "no-picture" },
    });
  });

  it("never encodes above the smallest picture any viewer decodes, and never sends one larger", async () => {
    const h = await createHarness({ warmLingerMs: 0 });
    const desktop = await h.viewer();
    const phone = await h.viewer();
    const stream = await openCold(desktop, "tab_cap", { maxLongSide: 4096, viewLongSide: 2560 });
    expect(h.starts[0]?.maxLongSide).toBe(2560);
    h.ingest(frame(stream, 1, 1, { key: true, width: 2560, height: 1600 }));
    expect((await desktop.reader.nextRecord()).type).toBe(MediaRecordType.STATE);
    expect(sequenceOf(await desktop.reader.nextRecord())).toBe(1);
    desktop.ws.send(encodeAckRecord(stream, 1, 1));

    // A phone that decodes at most 1920 joins: the producer is capped at once, without hysteresis.
    const before = h.producerOutbound.length;
    subscribe(phone.ws, {
      requestId: "cap-2",
      sessionId: "bsn_1",
      surfaceId: "tab_cap",
      mode: "watch",
      maxLongSide: 1920,
      viewLongSide: 1170,
    });
    expect((await phone.reader.nextRecord()).type).toBe(MediaRecordType.OPEN);
    await vi.waitFor(() =>
      expect(h.sent(MediaRecordType.RATE, before).at(-1)).toMatchObject({ maxLongSide: 1920 }),
    );

    // A keyframe still at the old size never reaches the phone; the resized one does.
    h.ingest(frame(stream, 1, 2, { key: true, width: 2560, height: 1600 }));
    h.ingest(config(stream, 2, 2));
    h.ingest(frame(stream, 2, 1, { key: true, width: 1920, height: 1200 }));
    const phoneRecords: MediaRecord[] = [];
    await vi.waitFor(() =>
      expect(
        phone.reader
          .drainInto(phoneRecords)
          .filter((r) => r.type === MediaRecordType.FRAME)
          .map((r) => r.type === MediaRecordType.FRAME && r.header.width),
      ).toEqual([1920]),
    );

    // A larger view on the phone cannot lift its own decode limit.
    phone.ws.send(encodeRateRecord({ stream, maxBitrateBps: 0, maxFps: 0, maxLongSide: 3840 }));
    h.advance(500);
    h.hub.sweep();
    expect(h.sent(MediaRecordType.RATE).at(-1)).toMatchObject({ maxLongSide: 1920 });

    // Once the phone leaves, the desktop's own view sets the size again.
    const beforeLeave = h.producerOutbound.length;
    phone.ws.send(
      encodeControlRecord({ type: MediaRecordType.UNSUBSCRIBE, stream, body: { stream } }),
    );
    await vi.waitFor(() =>
      expect(h.sent(MediaRecordType.RATE, beforeLeave).at(-1)).toMatchObject({ maxLongSide: 2560 }),
    );
  });

  it("keeps the last driver in charge across their control and watch subscriptions", async () => {
    const h = await createHarness();
    const desktop = controlledViewer(h.hub);
    const driverWatch = controlledViewer(h.hub);
    desktop.pong();
    driverWatch.pong();
    const phone = controlledViewer(h.hub);
    const spectator = controlledViewer(h.hub, userB);
    h.advance(100);
    phone.pong();
    spectator.pong();
    const target = { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_driver" } as const;
    for (const [viewer, mode] of [
      [desktop, "control"],
      [phone, "control"],
      [driverWatch, "watch"],
      [spectator, "watch"],
    ] as const) {
      viewer.send(
        encodeControlRecord({
          type: MediaRecordType.SUBSCRIBE,
          stream: 0,
          body: { requestId: mode, target, mode, maxLongSide: 2560, viewLongSide: 2560 },
        }),
      );
      await vi.waitFor(() =>
        expect(viewer.received.some((record) => record.type === MediaRecordType.OPEN)).toBe(true),
      );
    }
    const stream = h.starts[0]!.stream;
    const rate = () => h.sent(MediaRecordType.RATE).at(-1);
    expect(rate()).toMatchObject({ maxBitrateBps: 2_500_000 });
    h.ingest(frame(stream, 1, 1, { key: true }));
    h.advance(5);
    for (const viewer of [desktop, phone, driverWatch, spectator]) {
      viewer.send(encodeAckRecord(stream, 1, 1));
    }

    h.advance(2_000);
    h.hub.markViewerInput(userA, target.sessionId, target.surfaceId);
    expect(rate()).toMatchObject({ maxBitrateBps: 2_500_000 });
    phone.send(
      encodeControlRecord({ type: MediaRecordType.UNSUBSCRIBE, stream, body: { stream } }),
    );
    expect(rate()).toMatchObject({ maxBitrateBps: 18_000_000 });
    h.advance(11_000);
    h.hub.sweep();
    expect(rate()).toMatchObject({ maxBitrateBps: 18_000_000 });

    desktop.send(
      encodeControlRecord({ type: MediaRecordType.UNSUBSCRIBE, stream, body: { stream } }),
    );
    expect(rate()).toMatchObject({ maxBitrateBps: 18_000_000 });
    driverWatch.close();
    expect(rate()).toMatchObject({ maxBitrateBps: 2_500_000 });
    desktop.close();
    phone.close();
    spectator.close();
  });

  it("uses the last input login for both rate and view within every viewer's decode limit", async () => {
    const h = await createHarness();
    const local = controlledViewer(h.hub, userA, "local");
    const remote = controlledViewer(h.hub, userA, "remote");
    local.pong();
    h.advance(80);
    remote.pong();
    const stream = await subscribeControlled(local, "driver");
    h.ingest(frame(stream, 1, 1, { key: true }));
    await subscribeControlled(remote, "driver", "control", 1120, 1920);
    const rate = () => h.sent(MediaRecordType.RATE).at(-1);
    const input = (login: string) => h.hub.markViewerInput(userA, "bsn_1", "driver", login);
    expect(rate()).toMatchObject({ maxBitrateBps: 2_500_000, maxLongSide: 1920 });
    h.advance(500);
    input("local");
    expect(rate()).toMatchObject({ maxBitrateBps: 18_000_000, maxLongSide: 1920 });
    input("remote");
    h.advance(100);
    local.send(encodeRateRecord({ stream, maxLongSide: 2400, maxBitrateBps: 0, maxFps: 0 }));
    h.advance(50);
    h.hub.sweep();
    expect(rate()).toMatchObject({ maxBitrateBps: 2_500_000, maxLongSide: 1120 });
    h.advance(500);
    input("local");
    expect(rate()).toMatchObject({ maxBitrateBps: 18_000_000, maxLongSide: 1920 });
    expect(h.hub.streamDiagnostics("bsn_1", "driver")!.events.at(-1)).toMatchObject({
      type: "RATE",
      reason: "driver",
      previousBitrateBps: 2_500_000,
      previousLongSide: 1120,
      previousFps: 60,
      maxBitrateBps: 18_000_000,
      maxLongSide: 1920,
      maxFps: 60,
    });
    // The driver leaving hands control back to the smaller, slower device.
    local.close();
    expect(rate()).toMatchObject({ maxBitrateBps: 2_500_000, maxLongSide: 1120 });
    remote.close();
  });

  it("falls back to all controllers when the driving login is absent, even if its user remains", async () => {
    const h = await createHarness();
    const local = controlledViewer(h.hub, userA, "local");
    const remote = controlledViewer(h.hub, userA, "remote");
    const other = controlledViewer(h.hub, userB, "other");
    local.pong();
    remote.pong();
    h.advance(80);
    other.pong();
    const stream = await subscribeControlled(local, "fallback", "control", 960);
    await subscribeControlled(other, "fallback", "control", 1440);
    await subscribeControlled(remote, "fallback", "control", 1280);
    h.ingest(config(stream, 1));
    h.ingest(frame(stream, 1, 1, { key: true }));
    h.advance(500);
    h.hub.markViewerInput(userA, "bsn_1", "fallback", "remote");
    h.advance(150);
    h.hub.sweep();
    const rate = () => h.sent(MediaRecordType.RATE).at(-1);
    expect(rate()).toMatchObject({ maxBitrateBps: 18_000_000, maxLongSide: 1280 });
    remote.close();
    expect(rate()).toMatchObject({ maxBitrateBps: 2_500_000, maxLongSide: 1440 });
    local.close();
    other.close();
  });

  function paneConfig(stream: number): Uint8Array {
    return encodeControlRecord({
      type: MediaRecordType.CONFIG,
      stream,
      body: {
        epoch: 1,
        codec: MediaCodec.H264_ANNEX_B,
        viewportWidth: 756,
        viewportHeight: 825,
        captureWidth: 1320,
        captureHeight: 1440,
        deviceScaleFactor: 2,
        geometryRevision: 1,
      },
    });
  }

  it("ramps a healthy WAN pane directly from the conservative start to native size", async () => {
    const h = await createHarness();
    const viewer = controlledViewer(h.hub);
    h.advance(60);
    viewer.pong();
    const stream = await subscribeControlled(viewer, "wan-pane", "control", 1650);
    expect(h.starts[0]?.maxLongSide).toBe(1440);
    h.ingest(paneConfig(stream));
    for (let sequence = 1; sequence <= 50; sequence++) {
      h.ingest(
        frame(stream, 1, sequence, {
          key: sequence === 1,
          bytes: 1_000,
          width: 1320,
          height: 1440,
        }),
      );
      h.advance(60);
      viewer.send(encodeAckRecord(stream, 1, sequence));
    }
    const sides = h.producerOutbound.flatMap((r) =>
      r.type === MediaRecordType.RATE ? [r.maxLongSide] : [],
    );
    expect(sides.filter((side, i) => side !== sides[i - 1])).toEqual([1440, 1650]);
    viewer.close();
  });

  it("holds the first square-pane correction until motion has been constrained for 800 ms", async () => {
    const h = await createHarness();
    const viewer = controlledViewer(h.hub);
    h.advance(80);
    viewer.pong();
    const stream = await subscribeControlled(viewer, "pane", "control", 1650);
    expect(h.starts[0]?.maxLongSide).toBe(1440);
    h.ingest(paneConfig(stream));
    h.hub.sweep();
    h.ingest(frame(stream, 1, 1, { key: true, width: 1320, height: 1440 }));
    h.advance(799);
    h.hub.sweep();
    expect(h.sent(MediaRecordType.RATE)).toEqual([]);
    h.advance(1);
    h.hub.sweep();
    expect(h.sent(MediaRecordType.RATE)).toMatchObject([{ maxLongSide: 1280 }]);
    viewer.close();
  });

  it("waits for a continuous 1.5 seconds before the last 50 px to native size", async () => {
    const h = await createHarness();
    const viewer = controlledViewer(h.hub);
    viewer.pong();
    const stream = await subscribeControlled(viewer, "settle", "control", 1600);
    h.ingest(config(stream, 1));
    h.ingest(frame(stream, 1, 1, { key: true }));
    const view = (maxLongSide: number) => {
      viewer.send(encodeRateRecord({ stream, maxLongSide, maxBitrateBps: 0, maxFps: 0 }));
      h.hub.sweep();
    };
    view(1650);
    h.advance(1_200);
    view(1600);
    h.advance(100);
    view(1650);
    h.advance(1_499);
    h.hub.sweep();
    expect(h.sent(MediaRecordType.RATE)).toEqual([]);
    h.advance(1);
    h.hub.sweep();
    expect(h.sent(MediaRecordType.RATE)).toMatchObject([{ maxLongSide: 1650 }]);
    viewer.close();
  });

  it("holds browser resolution through a bitrate dip and coalesces small recovery steps", async () => {
    const h = await createHarness();
    const viewer = controlledViewer(h.hub);
    h.advance(30);
    viewer.pong();
    viewer.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: "control",
          target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_rate" },
          mode: "control",
          maxLongSide: 2560,
          viewLongSide: 2560,
        },
      }),
    );
    await vi.waitFor(() => expect(h.starts).toHaveLength(1));
    const stream = h.starts[0]!.stream;
    // Budget for a 4:3 pane at 30 fps until the first real CONFIG arrives.
    expect(h.starts[0]).toMatchObject({ maxLongSide: 1440 });
    h.ingest(
      encodeControlRecord({
        type: MediaRecordType.CONFIG,
        stream,
        body: {
          epoch: 1,
          codec: MediaCodec.H264_ANNEX_B,
          viewportWidth: 1280,
          viewportHeight: 800,
          captureWidth: 1600,
          captureHeight: 1000,
          deviceScaleFactor: 2,
          geometryRevision: 1,
        },
      }),
    );
    const deliver = (sequence: number, delay: number, bytes = 6) => {
      h.ingest(frame(stream, 1, sequence, { key: sequence === 1, bytes }));
      h.advance(delay);
      viewer.send(encodeAckRecord(stream, 1, sequence));
    };
    const view = (maxLongSide: number) =>
      viewer.send(encodeRateRecord({ stream, maxBitrateBps: 0, maxFps: 0, maxLongSide }));
    const rate = () => h.sent(MediaRecordType.RATE).at(-1);
    deliver(1, 30);
    // Clear ACKs on the tunnel climb out of 2.5 Mbps up to 14 Mbps and promote resolution to full 2560.
    let seq = 2;
    for (let step = 0; step < 12; step += 1) {
      h.advance(500);
      deliver(seq++, 30, 1_000);
      h.hub.sweep();
      if (step === 0) expect(rate()).toMatchObject({ maxBitrateBps: 3_125_000 });
      if (step === 1) expect(rate()).toMatchObject({ maxBitrateBps: 3_906_250 });
    }
    const promoted = rate();
    expect(promoted?.type).toBe(MediaRecordType.RATE);
    if (promoted?.type === MediaRecordType.RATE) {
      expect(promoted.maxBitrateBps).toBeGreaterThanOrEqual(7_500_000);
      expect(promoted.maxLongSide).toBe(2560);
    }

    // A 450 ms ACK on a 52,942-byte wire frame cuts the cap to ~800 kbps (< 30 fps at 2560).
    for (let step = 0; step < 2; step += 1) {
      h.advance(10);
      deliver(seq++, 450, 52_902);
    }
    expect(rate()).toMatchObject({ maxBitrateBps: 800_012, maxLongSide: 2560 });
    // Motion downscale holds briefly (800 ms) rather than sticking at 10 fps for 3 s.
    h.advance(799);
    h.hub.sweep();
    expect(rate()).toMatchObject({ maxLongSide: 2560 });
    h.advance(1);
    h.hub.sweep();
    expect(rate()).toMatchObject({ maxLongSide: 1280 });

    // Viewer shrinking view below current cap applies after profile hysteresis.
    view(1120);
    h.advance(149);
    h.hub.sweep();
    expect(rate()).toMatchObject({ maxLongSide: 1280 });
    h.advance(1);
    h.hub.sweep();
    expect(rate()).toMatchObject({ maxLongSide: 1120 });

    view(2560);
    h.advance(2_000);
    deliver(seq++, 30);
    h.hub.sweep();
    const recovered = rate();
    expect(recovered?.type).toBe(MediaRecordType.RATE);
    if (recovered?.type === MediaRecordType.RATE) {
      expect(recovered.maxLongSide).toBeGreaterThanOrEqual(1280);
    }
    viewer.close();
  });

  it("keeps display profile bounds and leaves frame cadence to the display producer", async () => {
    const h = await nativeHarness();
    const viewer = controlledViewer(h.hub);
    viewer.pong();
    viewer.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: "display",
          target: {
            kind: "display",
            source: { kind: "owner-view", viewId: "view-1", generation: 1 },
          },
          mode: "watch",
          maxLongSide: 3840,
          viewLongSide: 3840,
        },
      }),
    );
    await vi.waitFor(() =>
      expect(h.startProducer).toHaveBeenCalledWith(
        expect.objectContaining({
          maxLongSide: displayMaxMaxLongSide,
          maxFps: 60,
        }),
      ),
    );
    const opened = viewer.received.find((record) => record.type === MediaRecordType.OPEN)!;
    viewer.send(
      encodeRateRecord({ stream: opened.stream, maxBitrateBps: 0, maxFps: 0, maxLongSide: 256 }),
    );
    h.advance(400);
    h.hub.sweep();
    expect(h.outbound.findLast((record) => record.type === MediaRecordType.RATE)).toMatchObject({
      maxLongSide: displayMinMaxLongSide,
      maxFps: 0,
    });
    viewer.close();
  });

  it("reconciles rate immediately when a viewer's LAN pong arrives after subscribe", async () => {
    const h = await createHarness();
    const viewer = controlledViewer(h.hub);
    // Subscribe BEFORE the first WS pong arrives (starts at conservative WAN 2.5 Mbps).
    await subscribeControlled(viewer, "late_pong");
    const rate = () => h.sent(MediaRecordType.RATE).at(-1);
    expect(h.starts[0]).toMatchObject({ maxLongSide: 1440 });
    h.advance(4);
    viewer.pong();
    // Pong immediately promotes both bitrate and full resolution in one RATE without a delayed encoder restart.
    expect(rate()).toMatchObject({ maxBitrateBps: 18_000_000, maxLongSide: 2560 });
    viewer.close();
  });

  it("holds 3x mobile/foldable browser streams at 2x 60 fps until bitrate supports 60 fps past 2x", async () => {
    const h = await createHarness();
    const viewer = controlledViewer(h.hub);
    h.advance(30);
    viewer.pong(); // 30 ms WAN tunnel -> starts at 2.5 Mbps
    viewer.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: "duo",
          target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_duo" },
          mode: "control",
          maxLongSide: 2560,
          viewLongSide: 2535, // 669x845 @ 3x unfolded iPhone Duo
        },
      }),
    );
    await vi.waitFor(() => expect(h.starts).toHaveLength(1));
    const stream = h.starts[0]!.stream;
    h.ingest(
      encodeControlRecord({
        type: MediaRecordType.CONFIG,
        stream,
        body: {
          epoch: 1,
          codec: MediaCodec.H264_ANNEX_B,
          viewportWidth: 669,
          viewportHeight: 845,
          captureWidth: 1338,
          captureHeight: 1690,
          deviceScaleFactor: 2,
          geometryRevision: 1,
        },
      }),
    );
    const deliver = (sequence: number, delay: number, bytes = 1_000) => {
      h.ingest(frame(stream, 1, sequence, { key: sequence === 1, bytes }));
      h.advance(delay);
      viewer.send(encodeAckRecord(stream, 1, sequence));
    };
    const rate = () => h.sent(MediaRecordType.RATE).at(-1);
    deliver(1, 30);
    // Climb through ~7-9 Mbps (where 2x = 1690 runs at 60 fps, whereas 3x = 2535 would drop to 30 fps).
    let seq = 2;
    for (let step = 0; step < 5; step += 1) {
      h.advance(500);
      deliver(seq++, 30);
      h.hub.sweep();
    }
    const mid = rate();
    expect(mid?.type).toBe(MediaRecordType.RATE);
    if (mid?.type === MediaRecordType.RATE) {
      expect(mid.maxBitrateBps).toBeGreaterThanOrEqual(7_000_000);
      expect(mid.maxBitrateBps).toBeLessThan(10_000_000);
      // Stays at or below 2x Retina (1600..1690, sustaining 60 fps) instead of jumping to 3x (2535 @ 30 fps).
      expect(mid.maxLongSide).toBeGreaterThanOrEqual(1600);
      expect(mid.maxLongSide).toBeLessThanOrEqual(1690);
    }

    // Climb past 16 Mbps (60 fps now fits at full 3x = 2535).
    for (let step = 0; step < 5; step += 1) {
      h.advance(500);
      deliver(seq++, 30);
      h.hub.sweep();
    }
    const high = rate();
    expect(high?.type).toBe(MediaRecordType.RATE);
    if (high?.type === MediaRecordType.RATE) {
      expect(high.maxBitrateBps).toBeGreaterThanOrEqual(16_000_000);
      expect(high.maxLongSide).toBe(2535);
    }
    viewer.close();
  });

  it("keeps a sleeping tab asleep, forwards a viewer's KEYREQ once, and restarts cleanly on wake", async () => {
    const h = await createHarness();
    const v1 = await h.viewer();
    const stream = await openCold(v1, "tab_sleep");

    const epoch1 = (1 << 16) | 1;
    h.ingest(frame(stream, epoch1, 1, { key: true }));
    await v1.reader.nextRecord(); // live
    await v1.reader.nextRecord(); // f1

    // A decoder that lost its state asks for a keyframe; the producer is asked once.
    v1.ws.send(encodeKeyReqRecord(stream, epoch1));
    v1.ws.send(encodeKeyReqRecord(stream, epoch1));
    await vi.waitFor(() =>
      expect(h.sent(MediaRecordType.KEYREQ)).toEqual([
        { type: MediaRecordType.KEYREQ, stream, epoch: epoch1 },
      ]),
    );
    h.ingest(frame(stream, epoch1, 2));
    h.ingest(frame(stream, epoch1, 3, { key: true }));
    expect(sequenceOf(await v1.reader.nextRecord())).toBe(3);

    h.hub.notifyTargetAsleep("bsn_1", "tab_sleep");
    expect(await v1.reader.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "asleep", epoch: epoch1 },
    });
    expect(h.stops).toEqual([{ stream, sessionId: "bsn_1", surfaceId: "tab_sleep" }]);
    // Asleep owes no picture.
    h.advance(20_000);
    h.hub.sweep();
    expect(h.hub.streamCount).toBe(1);

    h.hub.notifyTargetAwake("bsn_1", "tab_sleep");
    expect(await v1.reader.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "starting", epoch: epoch1 },
    });
    expect(h.starts).toHaveLength(2);

    const epoch2 = (2 << 16) | 1;
    h.ingest(frame(stream, epoch2, 1, { key: true }));
    expect(await v1.reader.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "live", epoch: epoch2 },
    });
    const resumed = await v1.reader.nextRecord();
    expect(resumed.type === MediaRecordType.FRAME && resumed.header.epoch).toBe(epoch2);
  });

  it("shares one stream across browser aliases and closes the viewer on auth session end", async () => {
    const h = await createHarness({ warmLingerMs: 500 });
    const v1 = await h.viewer();

    subscribe(v1.ws, {
      requestId: "req-a",
      sessionId: "bsn_3",
      surfaceId: "tab_3",
      mode: "control",
    });
    expect((await v1.reader.nextRecord()).type).toBe(MediaRecordType.OPEN);
    await v1.reader.nextRecord(); // starting

    // The second alias reuses the existing pacer without arming warm linger.
    subscribe(v1.ws, {
      requestId: "req-b",
      sessionId: "bsn_3",
      surfaceId: "tab_3",
      mode: "control",
    });
    expect(await v1.reader.nextRecord()).toMatchObject({
      type: MediaRecordType.OPEN,
      body: { requestId: "req-b" },
    });
    h.advance(1_000);
    h.hub.sweep();
    expect(h.hub.streamCount).toBe(1);

    // Ending the viewer's auth session immediately closes the media socket with loginEnded.
    h.hub.closeAuthSession("auth-1");
    const closed = await v1.reader.waitClose();
    expect(closed.code).toBe(mediaCloseCodes.loginEnded);
  });

  it("closes with updateRequired (4010) on unsupported media wire version", async () => {
    const h = await createHarness();
    const v1 = await h.viewer();

    const badVersion = encodeAckRecord(1, 0, 1);
    badVersion[0] = 99;
    v1.ws.send(badVersion);
    const closed = await v1.reader.waitClose();
    expect(closed.code).toBe(mediaCloseCodes.updateRequired);
  });

  it("refuses a SUBSCRIBE without the device's decode limit as a protocol violation", async () => {
    const h = await createHarness();
    const v1 = await h.viewer();
    v1.ws.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: "old",
          target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_old" },
          mode: "control",
        },
      } as never),
    );
    expect((await v1.reader.waitClose()).code).toBe(mediaCloseCodes.protocolViolation);
  });

  it("answers a refused display SUBSCRIBE with CLOSE for its request, starting nothing", async () => {
    const h = await createHarness();
    const v1 = await h.viewer();
    v1.ws.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: "display-1",
          target: { kind: "display", source: { kind: "tab", tabId: "tab_window" } },
          mode: "watch",
          maxLongSide: 1920,
          viewLongSide: 640,
        },
      }),
    );
    expect(await v1.reader.nextRecord()).toEqual({
      type: MediaRecordType.CLOSE,
      stream: 0,
      body: {
        requestId: "display-1",
        reason: "Display not found",
        code: mediaCloseCodes.accessEnded,
      },
    });
    expect(h.hub.streamCount).toBe(0);
    expect(h.starts).toEqual([]);

    // The link stays usable for browser pictures.
    const stream = await openCold(v1, "tab_after_display");
    expect(stream).toBeGreaterThan(0);
  });

  it("P0-3 & P1-1: restarts producer with monotonic minGeneration on sleep->wake and uplink reconnect", async () => {
    const h = await createHarness();
    const v1 = await h.viewer();
    const stream = await openCold(v1, "tab_gen");

    const gen1Epoch = (1 << 16) | 1;
    h.ingest(config(stream, gen1Epoch));
    h.ingest(frame(stream, gen1Epoch, 1, { key: true }));
    await v1.reader.nextRecord(1_000, "gen1Live");
    await v1.reader.nextRecord(1_000, "gen1Cfg");
    await v1.reader.nextRecord(1_000, "gen1Frame");

    // Sleep -> Wake must request minGeneration = 2 so new TabStream emits > gen1Epoch cleanly!
    h.hub.notifyTargetAsleep("bsn_1", "tab_gen");
    await v1.reader.nextRecord(1_000, "asleep");
    h.hub.notifyTargetAwake("bsn_1", "tab_gen");
    await v1.reader.nextRecord(1_000, "wakeStarting");
    expect(h.starts.at(-1)?.minGeneration).toBe(2);

    const gen2Epoch = (2 << 16) | 1;
    h.ingest(config(stream, gen2Epoch, 2));
    h.ingest(frame(stream, gen2Epoch, 1, { key: true }));
    const wakeLive = await v1.reader.nextRecord(1_000, "wakeLive");
    expect(wakeLive.type === MediaRecordType.STATE && wakeLive.body.state).toBe("live");
    const wakeCfg = await v1.reader.nextRecord(1_000, "wakeCfg");
    expect(wakeCfg.type === MediaRecordType.CONFIG && wakeCfg.body.epoch).toBe(gen2Epoch);
    const wakeFrame = await v1.reader.nextRecord(1_000, "wakeFrame");
    expect(wakeFrame.type === MediaRecordType.FRAME && wakeFrame.header.epoch).toBe(gen2Epoch);

    // Producer detaches -> enters grace -> reattaches inside 5s -> Hub re-issues startProducer(minGeneration=3).
    h.hub.notifyProducerLost("runner-1:browser", "uplink-closed");
    const graceState = await v1.reader.nextRecord(1_000, "graceState");
    expect(graceState.type === MediaRecordType.STATE && graceState.body.state).toBe("starting");

    const uplinkUrl = new URL("/internal/v1/media", h.wsUrl);
    const uplinkWs = await connectWs(uplinkUrl.toString(), {
      Authorization: "Bearer uplink-ticket-1",
    });
    cleanups.push(() => uplinkWs.close());

    await vi.waitFor(() => {
      expect(h.starts.at(-1)?.minGeneration).toBe(3);
    });
    await v1.reader.nextRecord(1_000, "restartStarting");

    const gen3Epoch = (3 << 16) | 1;
    uplinkWs.send(config(stream, gen3Epoch, 3));
    uplinkWs.send(frame(stream, gen3Epoch, 1, { key: true }));
    const reLive = await v1.reader.nextRecord(3_000, "reLive");
    expect(reLive.type === MediaRecordType.STATE && reLive.body.state).toBe("live");
    const reCfg = await v1.reader.nextRecord(3_000, "reCfg");
    expect(reCfg.type === MediaRecordType.CONFIG && reCfg.body.epoch).toBe(gen3Epoch);
    const reFrame = await v1.reader.nextRecord(3_000, "reFrame");
    expect(reFrame.type === MediaRecordType.FRAME && reFrame.header.epoch).toBe(gen3Epoch);
  });

  it("P1-7: answers frames for an unknown stream handle with CLOSE(unknown-stream)", async () => {
    const h = await createHarness();
    h.ingest(frame(999, 1, 1, { key: true }));
    expect(h.sent(MediaRecordType.CLOSE)).toEqual([
      { type: MediaRecordType.CLOSE, stream: 999, body: { reason: "unknown-stream" } },
    ]);
  });

  it("P1-1: drops and ACKs stale-epoch and stale-generation frames without tearing down or paying the restart's picture", async () => {
    const h = await createHarness();
    const v1 = await h.viewer();
    const stream = await openCold(v1, "tab_stale");

    const gen1Epoch1 = (1 << 16) | 1;
    const gen1Epoch2 = (1 << 16) | 2;
    const gen2Epoch1 = (2 << 16) | 1;

    h.ingest(frame(stream, gen1Epoch2, 1, { key: true }));
    await v1.reader.nextRecord(); // live
    await v1.reader.nextRecord(); // f1

    // Late frame from earlier local epoch is silently dropped + ACKed.
    const before = h.producerOutbound.length;
    h.ingest(frame(stream, gen1Epoch1, 5));
    expect(h.hub.streamCount).toBe(1);
    expect(h.sent(MediaRecordType.ACK, before)).toEqual([
      { type: MediaRecordType.ACK, stream, epoch: gen1Epoch1, sequence: 5 },
    ]);

    h.hub.notifyTargetAsleep("bsn_1", "tab_stale");
    await v1.reader.nextRecord(); // asleep
    h.hub.notifyTargetAwake("bsn_1", "tab_stale");
    await v1.reader.nextRecord(); // starting
    expect(h.starts.at(-1)?.minGeneration).toBe(2);

    // A pre-restart generation's keyframe is dropped + ACKed and leaves the picture owed.
    const beforeStale = h.producerOutbound.length;
    h.ingest(frame(stream, (1 << 16) | 3, 1, { key: true }));
    expect(h.sent(MediaRecordType.ACK, beforeStale)).toHaveLength(1);
    h.advance(3_500);
    h.hub.sweep();
    expect(await v1.reader.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "failed", epoch: gen1Epoch2, reason: "no-picture" },
    });

    h.ingest(frame(stream, gen2Epoch1, 1, { key: true }));
    expect(await v1.reader.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "live", epoch: gen2Epoch1 },
    });
    const frameRec = await v1.reader.nextRecord();
    expect(frameRec.type === MediaRecordType.FRAME && frameRec.header.epoch).toBe(gen2Epoch1);

    // Same-epoch non-monotonic sequence still tears down as invalid.
    h.ingest(frame(stream, gen2Epoch1, 1));
    const closeRec = await v1.reader.nextRecord();
    expect(closeRec.type === MediaRecordType.CLOSE && closeRec.body.reason).toBe(
      "invalid-media-record",
    );
    expect(h.hub.streamCount).toBe(0);
  });

  it("P1-6: synchronously closes active uplink on notifyProducerLost and tears down immediately on revoked", async () => {
    const h = await createHarness();
    const uplinkUrl = new URL("/internal/v1/media", h.wsUrl);
    h.hub.notifyProducerAttached("runner-1:browser", "aux-1");

    const uplink1 = await connectWs(uplinkUrl.toString(), {
      Authorization: "Bearer uplink-revoke-1",
    });
    cleanups.push(() => uplink1.close());
    const uplink1Reader = makeSocketReader(uplink1);

    const v1 = await h.viewer();
    const stream = await openCold(v1, "tab_rev");

    // Mismatched auxiliaryStreamId is ignored: neither uplink nor stream closes.
    h.hub.notifyProducerLost("runner-1:browser", "revoked", "aux-stale");
    expect(h.hub.streamCount).toBe(1);
    expect(uplink1.readyState).toBe(WebSocket.OPEN);

    // Matching auxiliaryStreamId with reason="revoked" synchronously closes uplink with accessEnded
    // AND tears down the stream immediately with tryAgain: false (no 5s grace window).
    h.hub.notifyProducerLost("runner-1:browser", "revoked", "aux-1");
    const uplinkClose = await uplink1Reader.waitClose();
    expect(uplinkClose.code).toBe(mediaCloseCodes.accessEnded);

    expect(await v1.reader.nextRecord()).toEqual({
      type: MediaRecordType.CLOSE,
      stream,
      body: { reason: "revoked", code: mediaCloseCodes.accessEnded, tryAgain: false },
    });
    expect(h.hub.streamCount).toBe(0);

    // Non-revoked detach still closes the matching uplink synchronously while entering grace.
    h.hub.notifyProducerAttached("runner-1:browser", "aux-1");
    const uplink2 = await connectWs(uplinkUrl.toString(), {
      Authorization: "Bearer uplink-detach-2",
    });
    cleanups.push(() => uplink2.close());
    const uplink2Reader = makeSocketReader(uplink2);

    await openCold(v1, "tab_det");
    h.hub.notifyProducerLost("runner-1:browser", "transport-disconnected", "aux-1");
    const uplink2Close = await uplink2Reader.waitClose();
    expect(uplink2Close.code).toBe(mediaCloseCodes.tryAgain);
    const graceState = await v1.reader.nextRecord();
    expect(graceState.type === MediaRecordType.STATE && graceState.body.state).toBe("starting");
    expect(h.hub.streamCount).toBe(1);
  });

  it("P1-5: invokes onDetached viewing holds for each alias on unsubscribe and teardown", async () => {
    let activeHolds = 0;
    let totalAcquired = 0;
    const reauthFlags: boolean[] = [];

    const hub = new MediaHub({
      warmLingerMs: 0,
      authorizeViewer: async ({ target, reauthorize }) => {
        reauthFlags.push(Boolean(reauthorize));
        totalAcquired += 1;
        activeHolds += 1;
        let released = false;
        return {
          allowed: true,
          targetKey:
            target.kind === "browser" ? targetKeyOf(target.sessionId, target.surfaceId) : "native",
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

    subscribe(v1, { requestId: "h-1", sessionId: "bsn_h", surfaceId: "tab_h", mode: "watch" });
    const open1 = await r1.nextRecord();
    if (open1.type !== MediaRecordType.OPEN) throw new Error("expected OPEN");
    await r1.nextRecord(); // starting
    expect(activeHolds).toBe(1);

    // A second alias acquires its own hold on the same stream.
    subscribe(v1, { requestId: "h-2", sessionId: "bsn_h", surfaceId: "tab_h", mode: "control" });
    expect(await r1.nextRecord()).toMatchObject({
      type: MediaRecordType.OPEN,
      stream: open1.stream,
      body: { requestId: "h-2" },
    });
    expect(totalAcquired).toBe(2);
    expect(activeHolds).toBe(2);
    v1.send(
      encodeControlRecord({
        type: MediaRecordType.UNSUBSCRIBE,
        stream: open1.stream,
        body: { stream: open1.stream, requestId: "h-1" },
      }),
    );
    await vi.waitFor(() => expect(activeHolds).toBe(1));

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
    subscribe(v1, { requestId: "h-3", sessionId: "bsn_h", surfaceId: "tab_h", mode: "watch" });
    await r1.nextRecord(); // OPEN
    await r1.nextRecord(); // starting
    expect(activeHolds).toBe(1);
    hub.notifyTargetClosed("bsn_h", "tab_h");
    await r1.nextRecord(); // CLOSE
    expect(activeHolds).toBe(0);
    expect(reauthFlags).toEqual([false, false, false]);
  });

  it("treats an in-process producer like an uplink: superseded, detached into grace, restarted on return", async () => {
    const h = await createHarness();
    const v1 = await h.viewer();
    const stream = await openCold(v1, "tab_local");
    expect(h.starts).toEqual([
      { stream, sessionId: "bsn_1", surfaceId: "tab_local", maxLongSide: 2560 },
    ]);
    const gen1 = (1 << 16) | 1;
    h.ingest(config(stream, gen1));
    h.ingest(frame(stream, gen1, 1, { key: true }));
    expect((await v1.reader.nextRecord()).type).toBe(MediaRecordType.STATE);
    expect((await v1.reader.nextRecord()).type).toBe(MediaRecordType.CONFIG);
    expect(sequenceOf(await v1.reader.nextRecord())).toBe(1);

    // A newer producer replaces the first, which is closed; the stream restarts on the newer one.
    const second: MediaRecord[] = [];
    const secondLink = h.hub.attachLocalProducer("runner-1:browser", {
      send: (record) => second.push(decodeMediaRecord(record)),
      close: () => undefined,
    });
    expect(h.producerCloses).toEqual([
      { code: mediaCloseCodes.tryAgain, reason: "Superseded by a newer media producer" },
    ]);
    expect(await v1.reader.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "starting", epoch: gen1 },
    });
    expect(h.starts.at(-1)?.minGeneration).toBe(2);

    // The superseded producer's late records reach nobody and are not answered.
    const acksBefore = h.sent(MediaRecordType.ACK).length;
    h.ingest(frame(stream, (2 << 16) | 1, 1, { key: true }));
    expect(h.sent(MediaRecordType.ACK)).toHaveLength(acksBefore);
    expect(second).toEqual([]);

    const gen2 = (2 << 16) | 1;
    secondLink.ingest(config(stream, gen2, 2));
    secondLink.ingest(frame(stream, gen2, 1, { key: true }));
    expect(await v1.reader.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "live", epoch: gen2 },
    });
    expect((await v1.reader.nextRecord()).type).toBe(MediaRecordType.CONFIG);
    const gen2Frame = await v1.reader.nextRecord();
    expect(gen2Frame.type === MediaRecordType.FRAME && gen2Frame.header.epoch).toBe(gen2);
    expect(second).toEqual([{ type: MediaRecordType.ACK, stream, epoch: gen2, sequence: 1 }]);

    // The viewer asks for a keyframe, so a picture is owed when the producer goes.
    v1.ws.send(encodeKeyReqRecord(stream, gen2));
    await vi.waitFor(() =>
      expect(second.filter((record) => record.type === MediaRecordType.KEYREQ)).toHaveLength(1),
    );

    // A detach is producer grace, not a silent drop: viewers are told and the stream stays.
    secondLink.detach();
    expect(await v1.reader.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "starting", epoch: gen2, reason: "uplink-closed" },
    });
    expect(h.hub.streamCount).toBe(1);

    // A producer back within the grace restarts the stream with the next generation, and the
    // picture deadline counts from the restart, not from the keyframe owed before it.
    h.advance(3_000);
    h.hub.sweep();
    const thirdLink = h.hub.attachLocalProducer("runner-1:browser", {
      send: () => undefined,
      close: () => undefined,
    });
    expect(h.starts.at(-1)?.minGeneration).toBe(3);
    expect(await v1.reader.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "starting", epoch: gen2 },
    });
    h.advance(1_000);
    h.hub.sweep();
    const gen3 = (3 << 16) | 1;
    thirdLink.ingest(frame(stream, gen3, 1, { key: true }));
    expect(await v1.reader.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "live", epoch: gen3 },
    });
    expect(sequenceOf(await v1.reader.nextRecord())).toBe(1);

    // One that does not come back ends the stream retryably once the grace is out.
    thirdLink.detach();
    expect((await v1.reader.nextRecord()).type).toBe(MediaRecordType.STATE);
    h.advance(5_000);
    h.hub.sweep();
    expect(await v1.reader.nextRecord()).toEqual({
      type: MediaRecordType.CLOSE,
      stream,
      body: { reason: "producer-lost", code: mediaCloseCodes.tryAgain, tryAgain: true },
    });
    expect(h.stops).toEqual([{ stream, sessionId: "bsn_1", surfaceId: "tab_local" }]);
    expect(h.hub.streamCount).toBe(0);
  });

  it("starts nothing for a producer without a media link, and starts it when one attaches", async () => {
    const h = await createHarness();
    h.producer.detach();
    const v1 = await h.viewer();
    const stream = await openCold(v1, "tab_unlinked");
    expect(h.starts).toEqual([]);

    // The picture deadline still runs: the viewer is told, not left waiting.
    h.advance(3_500);
    h.hub.sweep();
    expect(await v1.reader.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "failed", epoch: 0, reason: "no-picture" },
    });

    const link = h.hub.attachLocalProducer("runner-1:browser", {
      send: () => undefined,
      close: () => undefined,
    });
    expect(h.starts).toEqual([
      {
        stream,
        sessionId: "bsn_1",
        surfaceId: "tab_unlinked",
        maxLongSide: 2560,
        minGeneration: 2,
      },
    ]);
    expect(await v1.reader.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "starting", epoch: 0 },
    });
    link.ingest(frame(stream, (2 << 16) | 1, 1, { key: true }));
    expect(await v1.reader.nextRecord()).toEqual({
      type: MediaRecordType.STATE,
      stream,
      body: { state: "live", epoch: (2 << 16) | 1 },
    });
    expect(sequenceOf(await v1.reader.nextRecord())).toBe(1);
  });

  it("takes each stream's codec from its producer's OPEN and CONFIG", async () => {
    const h = await createHarness();
    const join = async (requestId: string) => {
      const v = await h.viewer();
      subscribe(v.ws, { requestId, sessionId: "bsn_1", surfaceId: "tab_codec", mode: "watch" });
      const open = await v.reader.nextRecord();
      if (open.type !== MediaRecordType.OPEN) throw new Error("expected OPEN");
      return open;
    };

    // Nothing is assumed before the producer says.
    const first = await join("codec-1");
    expect(first.body.codec).toBeUndefined();

    h.ingest(
      encodeControlRecord({
        type: MediaRecordType.OPEN,
        stream: first.stream,
        body: { codec: MediaCodec.JPEG },
      }),
    );
    expect((await join("codec-2")).body.codec).toBe(MediaCodec.JPEG);

    h.ingest(config(first.stream, (1 << 16) | 1));
    expect((await join("codec-3")).body.codec).toBe(MediaCodec.H264_ANNEX_B);
  });

  it("isolates retained CONFIG and POSTER from buffer reuse without sampling JPEG frames", async () => {
    const posters: Uint8Array[] = [];
    const h = await createHarness({
      handlers: { onPoster: (poster) => posters.push(poster.payload) },
    });
    // Use an in-process local producer so `ingest(slab)` executes synchronously and we can
    // immediately overwrite the caller's backing slab right after `MediaHub.#ingest` returns.
    const local = h.hub.attachLocalProducer("runner-1:browser", {
      send: () => undefined,
      close: () => undefined,
    });
    const v1 = await h.viewer();
    const stream = await openCold(v1, "tab_copy");
    const epoch = (1 << 16) | 1;

    // CONFIG retained: pass a Node Buffer (like ws rawDataBuffer) and mutate it after ingest.
    const configSlab = Buffer.from(config(stream, epoch));
    const configSnapshot = configSlab.subarray().slice();
    const configExpected = decodeMediaRecord(Uint8Array.from(configSnapshot));
    local.ingest(configSlab);
    configSlab.fill(0xff);

    // POSTER retained: mutating caller Node Buffer must not corrupt poster payload or late joiner replay.
    const posterPayload = new Uint8Array([0xff, 0xd8, 0x11, 0x22, 0xff, 0xd9]);
    const posterSlab = Buffer.from(
      encodePosterRecord(
        { mime: MediaPosterMime.JPEG, stream, epoch, width: 320, height: 200 },
        posterPayload,
      ),
    );
    local.ingest(posterSlab);
    posterSlab.fill(0x00);
    expect(posters[0]).toEqual(posterPayload);
    await v1.reader.nextRecord(); // POSTER to v1

    // Live frames never replace the poster or supply unchecked thumbnails.
    const jpegPayload = new Uint8Array([0xff, 0xd8, 0x33, 0x44, 0xff, 0xd9]);
    const jpegSlab = Buffer.from(
      encodeFrameRecord(
        {
          flags: MediaFrameFlags.KEY,
          codec: MediaCodec.JPEG,
          stream,
          epoch,
          sequence: 1,
          keySequence: 1,
          ptsMicros: 1_000,
          width: 1280,
          height: 800,
        },
        jpegPayload,
      ),
    );
    local.ingest(jpegSlab);
    jpegSlab.fill(0x00);
    expect(posters).toEqual([posterPayload]);
    await v1.reader.nextRecord(); // STATE live
    expect(await v1.reader.nextRecord()).toEqual(configExpected);
    await v1.reader.nextRecord(); // FRAME 1

    // Late joiner still gets uncorrupted cached CONFIG and POSTER.
    const v2 = await h.viewer();
    subscribe(v2.ws, {
      requestId: "late-copy",
      sessionId: "bsn_1",
      surfaceId: "tab_copy",
      mode: "watch",
    });
    expect((await v2.reader.nextRecord()).type).toBe(MediaRecordType.OPEN);
    expect((await v2.reader.nextRecord()).type).toBe(MediaRecordType.STATE);
    const latePoster = await v2.reader.nextRecord();
    expect(latePoster.type).toBe(MediaRecordType.POSTER);
    if (latePoster.type === MediaRecordType.POSTER) {
      expect(latePoster.payload).toEqual(posterPayload);
    }
    local.ingest(frame(stream, epoch, 2, { key: true }));
    expect(await v2.reader.nextRecord()).toEqual(configExpected);
    expect(sequenceOf(await v2.reader.nextRecord())).toBe(2);
    local.detach();
  });

  it("promotes a saturated LAN stream from 18 Mbps all the way to the 20 Mbps ceiling", async () => {
    const clock = { nowMs: 1_000 };
    const producerOutbound: MediaRecord[] = [];
    const hub = new MediaHub({
      now: () => clock.nowMs,
      verifyUplinkTicket: () => {
        throw new Error("unused");
      },
      authorizeViewer: async ({ target }) =>
        target.kind === "browser"
          ? {
              allowed: true,
              targetKey: targetKeyOf(target.sessionId, target.surfaceId),
              producerId: "runner-1:browser",
              state: "live",
              documentId: "doc-1",
            }
          : { allowed: false, reason: "unsupported", code: mediaCloseCodes.accessEnded },
      startProducer: async () => {},
      stopProducer: async () => {},
    });
    const producer = hub.attachLocalProducer("runner-1:browser", {
      send: (rec) => producerOutbound.push(decodeMediaRecord(rec)),
      close: () => {},
    });
    cleanups.push(() => producer.detach());

    const viewer = controlledViewer(hub);
    clock.nowMs += 4;
    viewer.pong(); // 4 ms LAN RTT -> promotes initial cap to 18 Mbps
    viewer.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: "lan-20m",
          mode: "control",
          maxLongSide: 3840,
          viewLongSide: 2880,
          target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_lan20" },
        },
      }),
    );

    const findOpen = () => viewer.received.find((r) => r.type === MediaRecordType.OPEN);
    await vi.waitFor(() => expect(findOpen()).toBeDefined());
    const open = findOpen()!;
    if (open.type !== MediaRecordType.OPEN) return;
    const stream = open.stream;
    const epoch = (1 << 16) | 1;
    producer.ingest(config(stream, epoch));

    // Stream saturated LAN frames (~16 Mbps) until link clears its unproven 18 Mbps ceiling.
    for (let seq = 1; seq <= 80; seq += 1) {
      clock.nowMs += 16;
      producer.ingest(frame(stream, epoch, seq, { key: seq === 1, bytes: 32_000 }));
      clock.nowMs += 4;
      viewer.send(encodeAckRecord(stream, epoch, seq));
    }

    const rates = producerOutbound.filter((r) => r.type === MediaRecordType.RATE);
    expect(
      rates.some((r) => r.type === MediaRecordType.RATE && r.maxBitrateBps === 20_000_000),
    ).toBe(true);
  });

  it("retains zoom debounce on an already-promoted LAN stream instead of churning RATE", async () => {
    const clock = { nowMs: 1_000 };
    const producerOutbound: MediaRecord[] = [];
    const hub = new MediaHub({
      now: () => clock.nowMs,
      verifyUplinkTicket: () => {
        throw new Error("unused");
      },
      authorizeViewer: async ({ target }) =>
        target.kind === "browser"
          ? {
              allowed: true,
              targetKey: targetKeyOf(target.sessionId, target.surfaceId),
              producerId: "runner-1:browser",
              state: "live",
              documentId: "doc-1",
            }
          : { allowed: false, reason: "unsupported", code: mediaCloseCodes.accessEnded },
      startProducer: async () => {},
      stopProducer: async () => {},
    });
    const producer = hub.attachLocalProducer("runner-1:browser", {
      send: (rec) => producerOutbound.push(decodeMediaRecord(rec)),
      close: () => {},
    });
    cleanups.push(() => producer.detach());

    const viewer = controlledViewer(hub);
    clock.nowMs += 4;
    viewer.pong();
    viewer.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: "lan-zoom",
          mode: "control",
          maxLongSide: 3840,
          viewLongSide: 1200,
          target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_zoom" },
        },
      }),
    );

    const findOpen = () => viewer.received.find((r) => r.type === MediaRecordType.OPEN);
    await vi.waitFor(() => expect(findOpen()).toBeDefined());
    const open = findOpen()!;
    if (open.type !== MediaRecordType.OPEN) return;
    const stream = open.stream;
    const epoch = (1 << 16) | 1;
    producer.ingest(config(stream, epoch));
    producer.ingest(frame(stream, epoch, 1, { key: true, bytes: 10_000 }));
    clock.nowMs += 4;
    viewer.send(encodeAckRecord(stream, epoch, 1));

    const beforeRateCount = producerOutbound.filter((r) => r.type === MediaRecordType.RATE).length;
    let seq = 1;
    // Four rapid zoom increments totaling one full rung interleaved with ACKs over 68 ms must
    // preserve the 150 ms zoom debounce rather than emitting 4 RATE records immediately.
    for (const viewLongSide of [1240, 1280, 1320, 1360]) {
      clock.nowMs += 13;
      viewer.send(
        encodeRateRecord({
          stream,
          maxBitrateBps: 0,
          maxFps: 0,
          maxLongSide: viewLongSide,
        }),
      );
      seq += 1;
      producer.ingest(frame(stream, epoch, seq, { bytes: 5_000 }));
      clock.nowMs += 4;
      viewer.send(encodeAckRecord(stream, epoch, seq));
    }
    expect(producerOutbound.filter((r) => r.type === MediaRecordType.RATE).length).toBe(
      beforeRateCount,
    );

    // Once the 150 ms hysteresis settles, one coalesced RATE updates maxLongSide to 1360.
    clock.nowMs += 200;
    seq += 1;
    producer.ingest(frame(stream, epoch, seq, { bytes: 5_000 }));
    clock.nowMs += 4;
    viewer.send(encodeAckRecord(stream, epoch, seq));
    const afterRates = producerOutbound
      .filter((r) => r.type === MediaRecordType.RATE)
      .slice(beforeRateCount);
    expect(afterRates).toHaveLength(1);
    expect(afterRates[0]?.type === MediaRecordType.RATE ? afterRates[0].maxLongSide : null).toBe(
      1360,
    );
  });

  it("keeps Mac display constrained resolution target independent of previous encoded raster dimensions", async () => {
    const clock = { nowMs: 1_000 };
    const producerOutbound: MediaRecord[] = [];
    const hub = new MediaHub({
      now: () => clock.nowMs,
      verifyUplinkTicket: () => {
        throw new Error("unused");
      },
      authorizeViewer: async ({ target }) =>
        target.kind === "display"
          ? {
              allowed: true,
              targetKey: "mac-display-floor",
              producerId: "runner-1:integrations",
              state: "starting",
              warmPolicy: "provider",
            }
          : { allowed: false, reason: "unsupported", code: mediaCloseCodes.accessEnded },
      startProducer: async () => {},
      stopProducer: async () => {},
    });
    const producer = hub.attachLocalProducer("runner-1:integrations", {
      send: (rec) => producerOutbound.push(decodeMediaRecord(rec)),
      close: () => {},
    });
    cleanups.push(() => producer.detach());

    const viewer = controlledViewer(hub);
    clock.nowMs += 80;
    viewer.pong(); // 80 ms WAN RTT -> starts at 2.5 Mbps
    viewer.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: "disp-1",
          mode: "control",
          maxLongSide: displayMaxMaxLongSide,
          viewLongSide: 1920,
          target: {
            kind: "display",
            source: {
              kind: "owner-view",
              viewId: "cvw_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
              generation: 1,
            },
          },
        },
      }),
    );

    const findOpen = () => viewer.received.find((r) => r.type === MediaRecordType.OPEN);
    await vi.waitFor(() => expect(findOpen()).toBeDefined());
    const open = findOpen()!;
    if (open.type !== MediaRecordType.OPEN) return;
    const stream = open.stream;

    const emitDisplayConfig = (epoch: number, w: number, h: number) =>
      producer.ingest(
        encodeControlRecord({
          type: MediaRecordType.CONFIG,
          stream,
          body: {
            epoch,
            codec: MediaCodec.H264_ANNEX_B,
            viewportWidth: w,
            viewportHeight: h,
            captureWidth: w,
            captureHeight: h,
            deviceScaleFactor: 1,
            geometryRevision: epoch,
            displayWindow: true,
          },
        }),
      );

    // Drive the link to ~800 kbps via a confirmed standing queue on an 800x500 raster.
    const epoch1 = (1 << 16) | 1;
    emitDisplayConfig(epoch1, 800, 500);
    producer.ingest(
      frame(stream, epoch1, 1, { key: true, width: 800, height: 500, bytes: 60_000 }),
    );
    clock.nowMs += 600;
    viewer.send(encodeAckRecord(stream, epoch1, 1)); // observes queue
    clock.nowMs += 20;
    producer.ingest(
      frame(stream, epoch1, 2, { key: true, width: 800, height: 500, bytes: 60_000 }),
    );
    clock.nowMs += 600;
    viewer.send(encodeAckRecord(stream, epoch1, 2)); // confirms standing queue -> measured ~680 kbps cut
    // Hold past downscale dwell so rateDownscale settles.
    clock.nowMs += 1_000;
    producer.ingest(
      frame(stream, epoch1, 3, { key: true, width: 800, height: 500, bytes: 10_000 }),
    );
    clock.nowMs += 100;
    viewer.send(encodeAckRecord(stream, epoch1, 3));
    const rateAfterSmallRaster = producerOutbound
      .filter((r) => r.type === MediaRecordType.RATE)
      .at(-1);

    // Now switch CONFIG to a 1920x1200 raster at the same constrained bitrate; the computed
    // display target must stay identical rather than jumping because viewportLongSide changed.
    const epoch2 = (1 << 16) | 2;
    emitDisplayConfig(epoch2, 1920, 1200);
    clock.nowMs += 1_000;
    producer.ingest(
      frame(stream, epoch2, 1, { key: true, width: 1920, height: 1200, bytes: 10_000 }),
    );
    clock.nowMs += 100;
    viewer.send(encodeAckRecord(stream, epoch2, 1));
    const rateAfterLargeRaster = producerOutbound
      .filter((r) => r.type === MediaRecordType.RATE)
      .at(-1);

    expect(rateAfterSmallRaster?.type).toBe(MediaRecordType.RATE);
    expect(rateAfterLargeRaster?.type).toBe(MediaRecordType.RATE);
    if (
      rateAfterSmallRaster?.type === MediaRecordType.RATE &&
      rateAfterLargeRaster?.type === MediaRecordType.RATE
    ) {
      expect(rateAfterLargeRaster.maxLongSide).toBe(rateAfterSmallRaster.maxLongSide);
      expect(rateAfterSmallRaster.maxLongSide).toBeGreaterThanOrEqual(displayMinMaxLongSide);
    }
  });

  it("propagates WAN bandwidth expansion (3 -> 15 Mbps at 15 s) through MediaHub hysteresis cleanly by 30 s", async () => {
    const clock = { nowMs: 1_000 };
    let producerCapBps = 2_500_000;
    let keyRequested = false;
    const hub = new MediaHub({
      now: () => clock.nowMs,
      verifyUplinkTicket: () => {
        throw new Error("unused");
      },
      authorizeViewer: async ({ target }) =>
        target.kind === "browser"
          ? {
              allowed: true,
              targetKey: targetKeyOf(target.sessionId, target.surfaceId),
              producerId: "runner-1:browser",
              state: "live",
              documentId: "doc-1",
            }
          : { allowed: false, reason: "unsupported", code: mediaCloseCodes.accessEnded },
      startProducer: async () => {},
      stopProducer: async () => {},
    });
    const producer = hub.attachLocalProducer("runner-1:browser", {
      send: (rec) => {
        const decoded = decodeMediaRecord(rec);
        if (decoded.type === MediaRecordType.RATE && decoded.maxBitrateBps > 0) {
          producerCapBps = decoded.maxBitrateBps;
        } else if (decoded.type === MediaRecordType.KEYREQ) {
          keyRequested = true;
        }
      },
      close: () => {},
    });
    cleanups.push(() => producer.detach());

    const viewer = controlledViewer(hub);
    const rttMs = 80;
    clock.nowMs += rttMs;
    viewer.pong(); // 80 ms WAN RTT
    viewer.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: "wan-expand",
          mode: "control",
          maxLongSide: 3840,
          viewLongSide: 2880,
          target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_wan_expand" },
        },
      }),
    );

    const findOpen = () => viewer.received.find((r) => r.type === MediaRecordType.OPEN);
    await vi.waitFor(() => expect(findOpen()).toBeDefined());
    const open = findOpen()!;
    if (open.type !== MediaRecordType.OPEN) return;
    const stream = open.stream;
    const epoch = (1 << 16) | 1;
    producer.ingest(config(stream, epoch));

    const t0 = clock.nowMs;
    const inFlight: Array<{ sequence: number; ackAt: number }> = [];
    let wireFreeAt = t0;
    let seq = 0;
    let needKey = true;
    let deliveredCursor = viewer.received.length;

    const drainAcks = (now: number) => {
      while (inFlight[0] && inFlight[0].ackAt <= now) {
        const ack = inFlight.shift()!;
        clock.nowMs = ack.ackAt;
        viewer.send(encodeAckRecord(stream, epoch, ack.sequence));
      }
      clock.nowMs = now;
    };

    for (let elapsed = 20; elapsed <= 30_000; elapsed += 20) {
      const now = t0 + elapsed;
      drainAcks(now);
      const bottleneckBps = elapsed >= 15_000 ? 15_000_000 : 3_000_000;
      const key = needKey || keyRequested;
      const deltaBytes = Math.round((producerCapBps * 0.9) / 400);
      const bytes = key ? deltaBytes * 4 : deltaBytes;
      seq += 1;
      producer.ingest(frame(stream, epoch, seq, { key, bytes }));
      if (key) {
        needKey = false;
        keyRequested = false;
      }
      while (deliveredCursor < viewer.received.length) {
        const rec = viewer.received[deliveredCursor++]!;
        if (rec.type === MediaRecordType.FRAME) {
          wireFreeAt = Math.max(now, wireFreeAt) + (rec.payload.byteLength * 8_000) / bottleneckBps;
          inFlight.push({ sequence: rec.header.sequence, ackAt: wireFreeAt + rttMs });
        }
      }
    }
    drainAcks(t0 + 30_000);
    expect(producerCapBps).toBeGreaterThanOrEqual(12_000_000);
  });

  it("ranks active control viewers above a former driver's small watch-only preview", async () => {
    const clock = { nowMs: 1_000 };
    const producerRates: Array<{ maxLongSide: number; maxBitrateBps: number }> = [];
    const hub = new MediaHub({
      now: () => clock.nowMs,
      verifyUplinkTicket: () => {
        throw new Error("unused");
      },
      authorizeViewer: async ({ target }) =>
        target.kind === "browser"
          ? {
              allowed: true,
              targetKey: targetKeyOf(target.sessionId, target.surfaceId),
              producerId: "runner-1:browser",
              state: "live",
              documentId: "doc-1",
            }
          : { allowed: false, reason: "unsupported", code: mediaCloseCodes.accessEnded },
      startProducer: async () => {},
      stopProducer: async () => {},
    });
    const producer = hub.attachLocalProducer("runner-1:browser", {
      send: (rec) => {
        const decoded = decodeMediaRecord(rec);
        if (decoded.type === MediaRecordType.RATE) {
          producerRates.push({
            maxLongSide: decoded.maxLongSide,
            maxBitrateBps: decoded.maxBitrateBps,
          });
        }
      },
      close: () => {},
    });
    cleanups.push(() => producer.detach());

    const controllerB = controlledViewer(hub, "user-b" as UserId, "login-b");
    clock.nowMs += 4;
    controllerB.pong();
    controllerB.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: "ctrl-b",
          mode: "control",
          maxLongSide: 3840,
          viewLongSide: 1440,
          target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_prio" },
        },
      }),
    );
    await vi.waitFor(() =>
      expect(controllerB.received.some((r) => r.type === MediaRecordType.OPEN)).toBe(true),
    );

    // Former driver A had sent input earlier, then opens a tiny 300px watch-only preview.
    hub.markViewerInput("user-a" as UserId, "bsn_1", "tab_prio", "login-a");
    const watcherA = controlledViewer(hub, "user-a" as UserId, "login-a");
    watcherA.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: "watch-a",
          mode: "watch",
          maxLongSide: 3840,
          viewLongSide: 300,
          target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_prio" },
        },
      }),
    );
    await vi.waitFor(() =>
      expect(watcherA.received.some((r) => r.type === MediaRecordType.OPEN)).toBe(true),
    );

    // Controller B's 1440px view must never be downgraded by former driver A's watch-only preview.
    expect(producerRates.every((r) => r.maxLongSide >= 1440)).toBe(true);
  });

  it("delivers a late browser CONFIG immediately to viewers decoding that epoch and schedules a replacement IDR", async () => {
    const clock = { nowMs: 1_000 };
    const producerOutbound: MediaRecord[] = [];
    const hub = new MediaHub({
      now: () => clock.nowMs,
      verifyUplinkTicket: () => {
        throw new Error("unused");
      },
      authorizeViewer: async ({ target }) =>
        target.kind === "browser"
          ? {
              allowed: true,
              targetKey: targetKeyOf(target.sessionId, target.surfaceId),
              producerId: "runner-1:browser",
              state: "live",
              documentId: "doc-1",
            }
          : { allowed: false, reason: "unsupported", code: mediaCloseCodes.accessEnded },
      startProducer: async () => {},
      stopProducer: async () => {},
    });
    const producer = hub.attachLocalProducer("runner-1:browser", {
      send: (rec) => producerOutbound.push(decodeMediaRecord(rec)),
      close: () => {},
    });
    cleanups.push(() => producer.detach());

    const viewer = controlledViewer(hub);
    viewer.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: "late-cfg",
          mode: "control",
          maxLongSide: 3840,
          viewLongSide: 1440,
          target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_late_cfg" },
        },
      }),
    );
    const findOpen = () => viewer.received.find((r) => r.type === MediaRecordType.OPEN);
    await vi.waitFor(() => expect(findOpen()).toBeDefined());
    const open = findOpen()!;
    if (open.type !== MediaRecordType.OPEN) return;
    const stream = open.stream;
    const epoch = (1 << 16) | 1;

    // Producer emits keyframe BEFORE CONFIG.
    producer.ingest(frame(stream, epoch, 1, { key: true }));
    expect(viewer.received.filter((r) => r.type === MediaRecordType.CONFIG)).toHaveLength(0);
    expect(viewer.received.filter((r) => r.type === MediaRecordType.FRAME)).toHaveLength(1);

    // Late CONFIG arrives for that same epoch -> delivered immediately to viewer + schedules late-config KEYREQ.
    clock.nowMs += 500;
    const keyReqsBefore = producerOutbound.filter((r) => r.type === MediaRecordType.KEYREQ).length;
    producer.ingest(config(stream, epoch));
    expect(viewer.received.filter((r) => r.type === MediaRecordType.CONFIG)).toHaveLength(1);
    const keyReqsAfter = producerOutbound.filter((r) => r.type === MediaRecordType.KEYREQ).length;
    expect(keyReqsAfter).toBe(keyReqsBefore + 1);
    const diag = hub.streamDiagnostics("bsn_1", "tab_late_cfg");
    expect(diag?.events.some((e) => e.type === "KEYREQ" && e.reason === "late-config")).toBe(true);
  });

  it("re-pairs browser CONFIG and requires a fresh keyframe on repeated SUBSCRIBE with the same requestId", async () => {
    const clock = { nowMs: 1_000 };
    const hub = new MediaHub({
      now: () => clock.nowMs,
      verifyUplinkTicket: () => {
        throw new Error("unused");
      },
      authorizeViewer: async ({ target }) =>
        target.kind === "browser"
          ? {
              allowed: true,
              targetKey: targetKeyOf(target.sessionId, target.surfaceId),
              producerId: "runner-1:browser",
              state: "live",
              documentId: "doc-1",
            }
          : { allowed: false, reason: "unsupported", code: mediaCloseCodes.accessEnded },
      startProducer: async () => {},
      stopProducer: async () => {},
    });
    const producer = hub.attachLocalProducer("runner-1:browser", {
      send: () => {},
      close: () => {},
    });
    cleanups.push(() => producer.detach());

    const viewer = controlledViewer(hub);
    const subRecord = encodeControlRecord({
      type: MediaRecordType.SUBSCRIBE,
      stream: 0,
      body: {
        requestId: "same-req",
        mode: "control",
        maxLongSide: 3840,
        viewLongSide: 1440,
        target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_resub" },
      },
    });
    viewer.send(subRecord);
    const findOpen = () => viewer.received.find((r) => r.type === MediaRecordType.OPEN);
    await vi.waitFor(() => expect(findOpen()).toBeDefined());
    const open = findOpen()!;
    if (open.type !== MediaRecordType.OPEN) return;
    const stream = open.stream;
    const epoch = (1 << 16) | 1;

    producer.ingest(config(stream, epoch));
    producer.ingest(frame(stream, epoch, 1, { key: true }));
    viewer.send(encodeAckRecord(stream, epoch, 1));

    // Repeat SUBSCRIBE with the exact same requestId on the same stream.
    const beforeCount = viewer.received.length;
    viewer.send(subRecord);
    await vi.waitFor(() =>
      expect(viewer.received.slice(beforeCount).some((r) => r.type === MediaRecordType.OPEN)).toBe(
        true,
      ),
    );

    // A delta arriving after repeated OPEN must NOT leak before CONFIG + KEY.
    producer.ingest(frame(stream, epoch, 2, { key: false }));
    expect(
      viewer.received.slice(beforeCount).filter((r) => r.type === MediaRecordType.FRAME),
    ).toHaveLength(0);

    // Next keyframe delivers CONFIG followed by the keyframe cleanly.
    producer.ingest(frame(stream, epoch, 3, { key: true }));
    const afterTypes = viewer.received.slice(beforeCount).map((r) => r.type);
    const cfgIdx = afterTypes.indexOf(MediaRecordType.CONFIG);
    const frameIdx = afterTypes.indexOf(MediaRecordType.FRAME);
    expect(cfgIdx).toBeGreaterThan(-1);
    expect(frameIdx).toBeGreaterThan(cfgIdx);
  });
});
