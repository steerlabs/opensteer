import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { UserId } from "@opensteer/core";
import {
  MediaCodec,
  MediaFrameFlags,
  MediaRecordType,
  decodeMediaRecord,
  encodeAckRecord,
  encodeControlRecord,
  encodeFrameRecord,
  encodeRateRecord,
  type MediaRecord,
} from "@opensteer/media";
import { MediaHub, mediaCloseCodes, targetKeyOf } from "./media-hub.js";

/**
 * The hub's own suite moves an injected clock and calls `sweep()` itself, so it cannot tell whether
 * the hub would have woken by itself. Here nobody calls `sweep()`: after the last frame, ACK or
 * subscription nothing else happens, as on a still page, and each deadline must come from the hub's
 * own timers. `slackMs` is how late one may be.
 */
const slackMs = 150;
const sessionId = "bsn_1";
const surfaceId = "tab_still";
const producerId = "runner-1:browser";

let close: (() => void)[] = [];
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  for (const end of close.splice(0).reverse()) end();
  close = [];
  vi.useRealTimers();
});

function harness(kind: "browser" | "display" = "browser") {
  const starts: number[] = [];
  const stops: { stream: number; at: number }[] = [];
  const failures: string[] = [];
  const hub = new MediaHub({
    verifyUplinkTicket: () => {
      throw new Error("No uplink in this test");
    },
    authorizeViewer: async () => ({
      allowed: true,
      targetKey: kind === "browser" ? targetKeyOf(sessionId, surfaceId) : "window",
      producerId,
      state: "starting",
      ...(kind === "display" ? { warmPolicy: "provider" as const } : {}),
    }),
    startProducer: async ({ stream }) => {
      starts.push(stream);
    },
    stopProducer: async ({ stream }) => {
      stops.push({ stream, at: performance.now() });
    },
    onProducerFailure: (_stream, reason) => {
      failures.push(reason);
    },
  });
  const outbound: MediaRecord[] = [];
  const producer = hub.attachLocalProducer(producerId, {
    send: (record) => {
      outbound.push(decodeMediaRecord(record));
    },
    close: () => undefined,
  });
  close.push(() => hub.close());
  return {
    hub,
    starts,
    stops,
    failures,
    producer,
    sent: (type: number) => outbound.filter((record) => record.type === type),
  };
}

function viewer(hub: MediaHub, login = "auth-1") {
  const received: MediaRecord[] = [];
  const socket = Object.assign(new EventEmitter(), {
    OPEN: WebSocket.OPEN,
    readyState: WebSocket.OPEN as number,
    bufferedAmount: 0,
    // The device answers every ping, so only delivery progress is in question.
    ping: (payload = "") => {
      queueMicrotask(() => socket.emit("pong", Buffer.from(payload)));
    },
    send: (bytes: Uint8Array, _options: unknown, done: () => void) => {
      received.push(decodeMediaRecord(bytes));
      queueMicrotask(done);
    },
    close: () => {
      socket.readyState = WebSocket.CLOSED;
      socket.emit("close");
    },
    terminate: () => socket.close(),
  });
  hub.attachViewerSocket(socket as unknown as WebSocket, {
    userId: "usr_00000000-0000-4000-8000-000000000001" as UserId,
    authSessionId: login,
  });
  return {
    received,
    of: (type: number) => received.filter((record) => record.type === type),
    send: (record: Uint8Array) => socket.emit("message", Buffer.from(record), true),
    close: socket.close,
  };
}
type Viewer = ReturnType<typeof viewer>;

async function subscribe(
  to: Viewer,
  options: { readonly kind?: "browser" | "display"; readonly viewLongSide?: number } = {},
) {
  to.send(
    encodeControlRecord({
      type: MediaRecordType.SUBSCRIBE,
      stream: 0,
      body: {
        requestId: "request",
        mode: "control",
        maxLongSide: 2560,
        viewLongSide: options.viewLongSide ?? 2560,
        target:
          options.kind === "display"
            ? { kind: "display", source: { kind: "tab", tabId: "tab" } }
            : { kind: "browser", sessionId, surfaceId },
      },
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  const opened = to.received.findLast((record) => record.type === MediaRecordType.OPEN);
  if (opened?.type !== MediaRecordType.OPEN) throw new Error("The hub opened no stream");
  return opened.stream;
}

function frame(stream: number, sequence: number, bytes = 6): Uint8Array {
  const key = sequence === 1;
  const payload = new Uint8Array(bytes);
  payload.set([0, 0, 0, 1, key ? 0x65 : 0x41, sequence & 0xff]);
  return encodeFrameRecord(
    {
      flags: key ? MediaFrameFlags.KEY : MediaFrameFlags.NONE,
      codec: MediaCodec.H264_ANNEX_B,
      stream,
      epoch: 1,
      sequence,
      keySequence: 1,
      ptsMicros: sequence * 16_666,
      width: 1280,
      height: 800,
    },
    payload,
  );
}

function config(stream: number): Uint8Array {
  return encodeControlRecord({
    type: MediaRecordType.CONFIG,
    stream,
    body: {
      epoch: 1,
      codec: MediaCodec.H264_ANNEX_B,
      viewportWidth: 1280,
      viewportHeight: 800,
      captureWidth: 1280,
      captureHeight: 800,
      deviceScaleFactor: 1,
      geometryRevision: 1,
    },
  });
}

/** Nothing happens before `ms`, and it has happened by `ms + slackMs`. */
async function happensAt(ms: number, happened: () => boolean) {
  await vi.advanceTimersByTimeAsync(ms - 1);
  expect(happened(), `before ${ms} ms`).toBe(false);
  await vi.advanceTimersByTimeAsync(1 + slackMs);
  expect(happened(), `by ${ms + slackMs} ms`).toBe(true);
}

describe("MediaHub deadlines on a stream where nothing else happens", () => {
  it("says a picture that never came failed at 3.5 s, and ends the stream for a fresh one at 15 s", async () => {
    const h = harness();
    const v = viewer(h.hub);
    await subscribe(v);
    await happensAt(3_500, () =>
      v
        .of(MediaRecordType.STATE)
        .some((record) => record.type === MediaRecordType.STATE && record.body.state === "failed"),
    );
    await happensAt(15_000 - 3_500 - slackMs, () => v.of(MediaRecordType.CLOSE).length > 0);
    expect(v.of(MediaRecordType.CLOSE)).toMatchObject([
      { body: { reason: "no-picture", code: mediaCloseCodes.tryAgain, tryAgain: true } },
    ]);
    expect(h.stops).toHaveLength(1);
  });

  it("owes a viewer that joins a still, warm stream its picture on a deadline of its own", async () => {
    const h = harness();
    const first = viewer(h.hub);
    const stream = await subscribe(first);
    h.producer.ingest(config(stream));
    h.producer.ingest(frame(stream, 1));
    first.send(encodeAckRecord(stream, 1, 1));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.stops).toEqual([]);
    const joined = viewer(h.hub, "auth-2");
    expect(await subscribe(joined)).toBe(stream);
    await happensAt(3_500, () =>
      joined
        .of(MediaRecordType.STATE)
        .some((record) => record.type === MediaRecordType.STATE && record.body.state === "failed"),
    );
  });

  it("stops a browser's capture 15 s after its last viewer left, and not if one came back", async () => {
    const h = harness();
    const v = viewer(h.hub);
    const stream = await subscribe(v);
    h.producer.ingest(config(stream));
    h.producer.ingest(frame(stream, 1));
    v.close();
    await vi.advanceTimersByTimeAsync(10_000);
    const back = viewer(h.hub);
    expect(await subscribe(back)).toBe(stream);
    h.producer.ingest(frame(stream, 2));
    await vi.advanceTimersByTimeAsync(0);
    h.producer.ingest(
      encodeFrameRecord(
        {
          flags: MediaFrameFlags.KEY,
          codec: MediaCodec.H264_ANNEX_B,
          stream,
          epoch: 1,
          sequence: 3,
          keySequence: 3,
          ptsMicros: 50_000,
          width: 1280,
          height: 800,
        },
        new Uint8Array([0, 0, 0, 1, 0x65, 3]),
      ),
    );
    back.send(encodeAckRecord(stream, 1, 3));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.stops).toEqual([]);
    back.close();
    await happensAt(15_000, () => h.stops.length > 0);
    expect(h.hub.streamCount).toBe(0);
  });

  it("ends a stream whose computer did not come back within 5 s, telling the viewer to retry", async () => {
    const h = harness();
    const v = viewer(h.hub);
    const stream = await subscribe(v);
    h.producer.ingest(config(stream));
    h.producer.ingest(frame(stream, 1));
    v.send(encodeAckRecord(stream, 1, 1));
    h.producer.detach();
    await happensAt(5_000, () => v.of(MediaRecordType.CLOSE).length > 0);
    expect(v.of(MediaRecordType.CLOSE)).toMatchObject([
      { body: { reason: "producer-lost", tryAgain: true } },
    ]);
  });

  it("closes a viewer that stopped acknowledging 15 s after it ran out of credit, on a page that went still", async () => {
    const h = harness();
    const v = viewer(h.hub);
    const stream = await subscribe(v);
    h.producer.ingest(config(stream));
    // Far past the credit an unmeasured link gets: the viewer must skip, and nothing follows.
    for (let sequence = 1; sequence <= 12; sequence++)
      h.producer.ingest(frame(stream, sequence, 200_000));
    await happensAt(15_000, () => v.of(MediaRecordType.CLOSE).length > 0);
    expect(v.of(MediaRecordType.CLOSE)).toMatchObject([
      { body: { reason: "slow-viewer", tryAgain: true } },
    ]);
  });

  it("asks for the keyframe a skipped viewer needs once it drains, though the page sends no more", async () => {
    const h = harness();
    const v = viewer(h.hub);
    const stream = await subscribe(v);
    h.producer.ingest(config(stream));
    for (let sequence = 1; sequence <= 12; sequence++)
      h.producer.ingest(frame(stream, sequence, 200_000));
    await vi.advanceTimersByTimeAsync(1_000);
    const before = h.sent(MediaRecordType.KEYREQ).length;
    const last = v.of(MediaRecordType.FRAME).at(-1);
    if (last?.type !== MediaRecordType.FRAME) throw new Error("No frame was sent");
    v.send(encodeAckRecord(stream, 1, last.header.sequence));
    await vi.advanceTimersByTimeAsync(300 + slackMs);
    expect(h.sent(MediaRecordType.KEYREQ).length).toBeGreaterThan(before);
  });

  it("raises the picture to a slightly larger view after it held for 1.5 s, on a still page", async () => {
    const h = harness();
    const v = viewer(h.hub);
    const stream = await subscribe(v, { viewLongSide: 1600 });
    h.producer.ingest(config(stream));
    h.producer.ingest(frame(stream, 1));
    v.send(encodeAckRecord(stream, 1, 1));
    await vi.advanceTimersByTimeAsync(5_000);
    const before = h.sent(MediaRecordType.RATE).length;
    v.send(encodeRateRecord({ stream, maxLongSide: 1650, maxBitrateBps: 0, maxFps: 0 }));
    await happensAt(1_500, () => h.sent(MediaRecordType.RATE).length > before);
    expect(h.sent(MediaRecordType.RATE).at(-1)).toMatchObject({ maxLongSide: 1650 });
  });

  it("reports a window capture that never drew at its first-picture deadline", async () => {
    const h = harness("display");
    const v = viewer(h.hub);
    await subscribe(v, { kind: "display" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.failures).toEqual(["capture-timeout"]);
    expect(v.of(MediaRecordType.CLOSE)).toHaveLength(1);
    expect(h.stops).toHaveLength(1);
  });

  it("keeps no timer once the last stream has ended", async () => {
    const h = harness();
    const v = viewer(h.hub);
    await subscribe(v);
    v.close();
    h.hub.close();
    close = [];
    expect(vi.getTimerCount()).toBe(0);
  });
});
