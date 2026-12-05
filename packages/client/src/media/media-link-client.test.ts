import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MediaCodec,
  MediaFrameFlags,
  MediaPosterMime,
  MediaRecordType,
  decodeMediaRecord,
  encodeControlRecord,
  encodeFrameRecord,
  encodePosterRecord,
  readFrameHeader,
  type MediaFrameHeader,
  type MediaRecord,
  type MediaStreamLifecycleState,
} from "@opensteer/media";
import {
  MediaLinkClient,
  type BinaryMediaTransport,
  type BinaryMediaTransportCallbacks,
  type MediaSubscriptionCallbacks,
  type MediaViewState,
} from "./media-link-client.js";

function harness() {
  const sent: MediaRecord[] = [];
  let callbacks: BinaryMediaTransportCallbacks | null = null;
  let readyState: BinaryMediaTransport["readyState"] = "connecting";
  let connects = 0;
  const client = new MediaLinkClient(
    (cb) => {
      connects += 1;
      callbacks = cb;
      readyState = "connecting";
      return {
        get readyState() {
          return readyState;
        },
        send: (record) => sent.push(decodeMediaRecord(record)),
        close: () => {
          readyState = "closed";
        },
      };
    },
    { maxLongSide: 4096 },
  );
  return {
    client,
    sent,
    get connects() {
      return connects;
    },
    open() {
      readyState = "open";
      callbacks!.onOpen();
    },
    deliver(raw: Uint8Array) {
      callbacks!.onMessage(raw);
    },
    drop(code = 1006) {
      readyState = "closed";
      callbacks!.onClose(code, "");
    },
    of<T extends MediaRecord["type"]>(type: T): Extract<MediaRecord, { type: T }>[] {
      return sent.filter((r): r is Extract<MediaRecord, { type: T }> => r.type === type);
    },
    lastRequestId(): string {
      const subscribe = sent.filter((r) => r.type === MediaRecordType.SUBSCRIBE).at(-1);
      if (subscribe?.type !== MediaRecordType.SUBSCRIBE) throw new Error("no SUBSCRIBE sent");
      return subscribe.body.requestId;
    },
  };
}

function view() {
  const states: MediaViewState[] = [];
  const frames: MediaFrameHeader[] = [];
  const callbacks: MediaSubscriptionCallbacks = {
    onState: (state) => states.push(state),
    onFrame: (header) => frames.push(header),
  };
  return { states, frames, callbacks, last: () => states.at(-1) };
}

const open = (stream: number, requestId: string) =>
  encodeControlRecord({ type: MediaRecordType.OPEN, stream, body: { requestId } });
const state = (stream: number, value: MediaStreamLifecycleState, reason?: string) =>
  encodeControlRecord({
    type: MediaRecordType.STATE,
    stream,
    body: { state: value, epoch: 1, ...(reason ? { reason } : {}) },
  });
const config = (stream: number) =>
  encodeControlRecord({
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
const poster = (stream: number) =>
  encodePosterRecord(
    { mime: MediaPosterMime.JPEG, stream, epoch: 1, width: 64, height: 40 },
    new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
  );
const frame = (stream: number, sequence: number, key = false, epoch = 1) =>
  encodeFrameRecord(
    {
      flags: key ? MediaFrameFlags.KEY : MediaFrameFlags.NONE,
      codec: MediaCodec.H264_ANNEX_B,
      stream,
      epoch,
      sequence,
      keySequence: key ? sequence : 1,
      ptsMicros: sequence * 1_000,
      width: 1280,
      height: 800,
    },
    new Uint8Array([0, 0, 0, 1, key ? 0x65 : 0x41]),
  );

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, index) =>
    permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
      item,
      ...rest,
    ]),
  );
}

describe("MediaLinkClient", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("multiplexes streams, advertises the decode limit and view size, and forwards frames zero-copy", () => {
    const h = harness();
    const a = view();
    const b = view();
    h.client.subscribe({
      sessionId: "bsn_1",
      surfaceId: "tab_a",
      mode: "control",
      viewLongSide: 1920,
      callbacks: a.callbacks,
    });
    h.open();
    h.client.subscribe({
      sessionId: "bsn_1",
      surfaceId: "tab_b",
      mode: "watch",
      viewLongSide: 320,
      callbacks: b.callbacks,
    });
    const subscribes = h.of(MediaRecordType.SUBSCRIBE);
    expect(subscribes.map((r) => r.body)).toEqual([
      expect.objectContaining({
        target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_a" },
        mode: "control",
        maxLongSide: 4096,
        viewLongSide: 1920,
      }),
      expect.objectContaining({
        target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_b" },
        mode: "watch",
        maxLongSide: 4096,
        viewLongSide: 320,
      }),
    ]);
    h.deliver(open(1, subscribes[0]!.body.requestId));
    h.deliver(open(2, subscribes[1]!.body.requestId));
    const raw = frame(2, 1, true);
    let payload: Uint8Array | null = null;
    h.client.subscribe({
      sessionId: "bsn_1",
      surfaceId: "tab_b",
      mode: "watch",
      viewLongSide: 320,
      callbacks: { onFrame: (_header, bytes) => (payload = bytes) },
    });
    h.deliver(raw);
    expect(a.frames).toEqual([]);
    expect(b.frames.map((f) => f.sequence)).toEqual([1]);
    expect(payload!.buffer).toBe(raw.buffer);

    // A dropped socket resubscribes everything on the next one, with nothing to resume.
    h.drop();
    expect(a.last()).toEqual({ phase: "connecting", stale: true });
    vi.advanceTimersByTime(250);
    expect(h.connects).toBe(2);
    h.open();
    expect(h.of(MediaRecordType.SUBSCRIBE)).toHaveLength(4);
  });

  describe("is stale until a frame of this subscription is decoded, whatever order CONFIG, STATE and the poster take", () => {
    const records = ["config", "state", "poster", "keyframe"] as const;
    it.each(permutations(records).map((order) => [order.join(" → "), order] as const))(
      "%s",
      (_label, order) => {
        const h = harness();
        const v = view();
        let decodable: MediaFrameHeader | null = null;
        const handle = h.client.subscribe({
          sessionId: "bsn_1",
          surfaceId: "tab_1",
          mode: "control",
          viewLongSide: 1280,
          callbacks: { ...v.callbacks, onFrame: (header) => (decodable = header) },
        });
        h.open();
        h.deliver(open(3, h.lastRequestId()));
        for (const record of order) {
          h.deliver(
            record === "config"
              ? config(3)
              : record === "state"
                ? state(3, "live")
                : record === "poster"
                  ? poster(3)
                  : frame(3, 7, true),
          );
          expect(v.last()?.stale).toBe(true);
        }
        expect(h.of(MediaRecordType.ACK)).toEqual([]);
        handle.decoded(decodable!);
        expect(v.last()).toEqual({ phase: "live", stale: false });
        expect(h.of(MediaRecordType.ACK)).toEqual([
          { type: MediaRecordType.ACK, stream: 3, epoch: 1, sequence: 7 },
        ]);
        // Nothing after the decoded frame makes this subscription stale again.
        h.deliver(state(3, "starting"));
        h.deliver(config(3));
        h.deliver(poster(3));
        expect(v.last()).toEqual({ phase: "connecting", stale: false });
      },
    );
  });

  it("never lets a frame of an earlier subscription clear staleness or ACK the new one", () => {
    const h = harness();
    const v = view();
    const handle = h.client.subscribe({
      sessionId: "bsn_1",
      surfaceId: "tab_1",
      mode: "watch",
      viewLongSide: 1280,
      callbacks: v.callbacks,
    });
    h.open();
    h.deliver(open(3, h.lastRequestId()));
    h.deliver(frame(3, 10, true));
    h.deliver(frame(3, 11));
    handle.decoded(v.frames[0]!);
    expect(v.last()?.stale).toBe(false);

    // A controlling view joins, so the channel subscribes again in place on the same stream;
    // frames of the old subscription still in the decoder come out after the new OPEN and
    // count for nothing.
    h.client.subscribe({
      sessionId: "bsn_1",
      surfaceId: "tab_1",
      mode: "control",
      viewLongSide: 1920,
      callbacks: {},
    });
    expect(h.of(MediaRecordType.SUBSCRIBE).at(-1)?.body.mode).toBe("control");
    expect(v.last()?.stale).toBe(false);
    h.deliver(open(3, h.lastRequestId()));
    expect(v.last()).toEqual({ phase: "connecting", stale: true });
    const acksBefore = h.of(MediaRecordType.ACK).length;
    handle.decoded(v.frames[1]!);
    expect(v.last()?.stale).toBe(true);
    // A keyframe of another stream handle never counts either.
    handle.decoded(readFrameHeader(frame(9, 20, true)));
    expect(v.last()?.stale).toBe(true);
    expect(h.of(MediaRecordType.ACK)).toHaveLength(acksBefore);

    h.deliver(frame(3, 12, true));
    handle.decoded(v.frames[2]!);
    expect(v.last()?.stale).toBe(false);
    expect(h.of(MediaRecordType.ACK).at(-1)).toEqual({
      type: MediaRecordType.ACK,
      stream: 3,
      epoch: 1,
      sequence: 12,
    });
  });

  it("asks for a keyframe at 1 s and fails with no-picture at 6 s when the Host says nothing", () => {
    const h = harness();
    const v = view();
    const handle = h.client.subscribe({
      sessionId: "bsn_1",
      surfaceId: "tab_1",
      mode: "control",
      viewLongSide: 1280,
      callbacks: v.callbacks,
    });
    h.open();
    h.deliver(open(5, h.lastRequestId()));
    h.deliver(state(5, "starting"));
    vi.advanceTimersByTime(999);
    expect(h.of(MediaRecordType.KEYREQ)).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(h.of(MediaRecordType.KEYREQ)).toEqual([
      { type: MediaRecordType.KEYREQ, stream: 5, epoch: 0 },
    ]);
    vi.advanceTimersByTime(4_999);
    expect(v.last()).toEqual({ phase: "connecting", stale: true });
    vi.advanceTimersByTime(1);
    expect(v.last()).toEqual({ phase: "failed", reason: "no-picture", stale: true });

    // A retryable CLOSE resubscribes but does not hide the failure behind a fresh wait.
    h.deliver(
      encodeControlRecord({
        type: MediaRecordType.CLOSE,
        stream: 5,
        body: { reason: "producer-start-failed", code: 1013, tryAgain: true },
      }),
    );
    expect(v.last()).toEqual({ phase: "failed", reason: "no-picture", stale: true });
    vi.advanceTimersByTime(250);
    expect(h.of(MediaRecordType.SUBSCRIBE)).toHaveLength(2);

    // The first decoded frame ends the failure and the watchdog for good.
    h.deliver(open(5, h.lastRequestId()));
    h.deliver(frame(5, 1, true));
    handle.decoded(v.frames[0]!);
    expect(v.last()).toEqual({ phase: "connecting", stale: false });
    vi.advanceTimersByTime(60_000);
    expect(v.last()).toEqual({ phase: "connecting", stale: false });
    expect(h.of(MediaRecordType.KEYREQ)).toHaveLength(1);
  });

  it("reports the Host's failure at once and never runs the watchdog after the first frame", () => {
    const h = harness();
    const v = view();
    const handle = h.client.subscribe({
      sessionId: "bsn_1",
      surfaceId: "tab_1",
      mode: "control",
      viewLongSide: 1280,
      callbacks: v.callbacks,
    });
    h.open();
    h.deliver(open(5, h.lastRequestId()));
    h.deliver(state(5, "failed", "no-picture"));
    expect(v.last()).toEqual({ phase: "failed", reason: "no-picture", stale: true });
    vi.advanceTimersByTime(10_000);
    expect(h.of(MediaRecordType.KEYREQ)).toEqual([]);

    // The Host recovers: a new frame paints and the subscription is live.
    h.deliver(state(5, "live"));
    h.deliver(frame(5, 1, true));
    handle.decoded(v.frames[0]!);
    expect(v.last()).toEqual({ phase: "live", stale: false });

    // A static page sends nothing for a long time: no watchdog, no KEYREQ.
    vi.advanceTimersByTime(60_000);
    expect(v.last()).toEqual({ phase: "live", stale: false });
    expect(h.of(MediaRecordType.KEYREQ)).toEqual([]);

    // An asleep tab is a failure the view can name. A view mounted again onto the failed
    // subscription (its Retry) subscribes it again, for every view sharing it.
    h.deliver(state(5, "asleep"));
    expect(v.last()).toEqual({ phase: "failed", reason: "asleep", stale: false });
    const remounted = view();
    h.client.subscribe({
      sessionId: "bsn_1",
      surfaceId: "tab_1",
      mode: "control",
      viewLongSide: 1280,
      callbacks: remounted.callbacks,
    });
    expect(h.of(MediaRecordType.SUBSCRIBE)).toHaveLength(2);
    expect(v.last()).toEqual({ phase: "connecting", stale: false });
    expect(remounted.last()).toEqual({ phase: "connecting", stale: true });
  });

  it("clears a no-picture failure once a frame decodes", () => {
    const h = harness();
    const v = view();
    const handle = h.client.subscribe({
      sessionId: "bsn_1",
      surfaceId: "tab_1",
      mode: "control",
      viewLongSide: 1280,
      callbacks: v.callbacks,
    });
    h.open();
    h.deliver(open(5, h.lastRequestId()));
    vi.advanceTimersByTime(6_000);
    expect(v.last()).toEqual({ phase: "failed", reason: "no-picture", stale: true });
    h.deliver(state(5, "live"));
    h.deliver(frame(5, 1, true));
    handle.decoded(v.frames[0]!);
    expect(v.last()).toEqual({ phase: "live", stale: false });
  });

  it("fans out one Host subscription to several views, each stale until it decodes, ACKing the slowest", () => {
    const h = harness();
    const main = view();
    const thumb = view();
    const mainHandle = h.client.subscribe({
      sessionId: "bsn_1",
      surfaceId: "tab_1",
      mode: "control",
      viewLongSide: 1920,
      callbacks: main.callbacks,
    });
    h.open();
    h.deliver(open(4, h.lastRequestId()));
    h.deliver(state(4, "live"));
    h.deliver(frame(4, 1, true));
    mainHandle.decoded(main.frames[0]!);

    const thumbHandle = h.client.subscribe({
      sessionId: "bsn_1",
      surfaceId: "tab_1",
      mode: "control",
      viewLongSide: 256,
      callbacks: thumb.callbacks,
    });
    // One Host subscription; the joiner asks for the keyframe it needs.
    expect(h.of(MediaRecordType.SUBSCRIBE)).toHaveLength(1);
    expect(h.of(MediaRecordType.KEYREQ)).toEqual([
      { type: MediaRecordType.KEYREQ, stream: 4, epoch: 0 },
    ]);
    expect(thumb.last()).toEqual({ phase: "live", stale: true });

    h.deliver(frame(4, 2));
    mainHandle.decoded(main.frames[1]!);
    h.deliver(frame(4, 3, true));
    mainHandle.decoded(main.frames[2]!);
    // The thumbnail skipped delta 2 and decodes keyframe 3.
    thumbHandle.decoded(thumb.frames[1]!);
    expect(thumb.last()).toEqual({ phase: "live", stale: false });
    expect(h.of(MediaRecordType.ACK).map((a) => a.sequence)).toEqual([1, 2, 3, 3]);

    // A retryable CLOSE keeps both views and resubscribes once.
    h.deliver(
      encodeControlRecord({
        type: MediaRecordType.CLOSE,
        stream: 4,
        body: { reason: "slow-viewer", code: 1013, tryAgain: true },
      }),
    );
    expect(main.last()).toEqual({ phase: "connecting", stale: true });
    expect(thumb.last()).toEqual({ phase: "connecting", stale: true });
    vi.advanceTimersByTime(250);
    expect(h.of(MediaRecordType.SUBSCRIBE)).toHaveLength(2);
    expect(h.of(MediaRecordType.SUBSCRIBE).at(-1)?.body.viewLongSide).toBe(1920);
    mainHandle.unsubscribe();
    thumbHandle.unsubscribe();
    expect(h.of(MediaRecordType.UNSUBSCRIBE)).toHaveLength(1);
  });

  it("maps a pre-OPEN CLOSE(stream=0, requestId) to the pending subscription as a failure", () => {
    const h = harness();
    const v = view();
    h.client.subscribe({
      sessionId: "bsn_1",
      surfaceId: "tab_missing",
      mode: "control",
      viewLongSide: 1280,
      callbacks: v.callbacks,
    });
    h.open();
    h.deliver(
      encodeControlRecord({
        type: MediaRecordType.CLOSE,
        stream: 0,
        body: { requestId: h.lastRequestId(), code: 4003, reason: "Tab not found" },
      }),
    );
    expect(v.last()).toEqual({ phase: "failed", reason: "Tab not found", stale: true });
    vi.advanceTimersByTime(10_000);
    expect(h.of(MediaRecordType.SUBSCRIBE)).toHaveLength(1);
  });

  it("fails every view with update-required on close code 4010 and stops reconnecting", () => {
    const h = harness();
    const v = view();
    h.client.subscribe({
      sessionId: "bsn_1",
      surfaceId: "tab_1",
      mode: "watch",
      viewLongSide: 1280,
      callbacks: v.callbacks,
    });
    h.drop(4010);
    expect(v.last()).toEqual({ phase: "failed", reason: "update-required", stale: true });
    h.client.reconnect();
    vi.advanceTimersByTime(10_000);
    expect(h.connects).toBe(1);
  });

  it("re-sends SUBSCRIBE when the effective mode upgrades on join and downgrades on leave", () => {
    const h = harness();
    const watchSub = h.client.subscribe({
      sessionId: "bsn_mode",
      surfaceId: "tab_mode",
      mode: "watch",
      viewLongSide: 320,
      callbacks: {},
    });
    h.open();
    h.deliver(open(4, h.lastRequestId()));
    const controlSub = h.client.subscribe({
      sessionId: "bsn_mode",
      surfaceId: "tab_mode",
      mode: "control",
      viewLongSide: 1920,
      callbacks: {},
    });
    expect(h.of(MediaRecordType.SUBSCRIBE).at(-1)?.body).toMatchObject({
      mode: "control",
      viewLongSide: 1920,
    });
    controlSub.unsubscribe();
    expect(h.of(MediaRecordType.SUBSCRIBE).at(-1)?.body).toMatchObject({
      mode: "watch",
      viewLongSide: 320,
    });
    watchSub.unsubscribe();
    expect(h.sent.at(-1)?.type).toBe(MediaRecordType.UNSUBSCRIBE);
  });

  it("pausing ends every Host subscription; resuming subscribes again and restarts the watchdog", () => {
    const h = harness();
    const v = view();
    const handle = h.client.subscribe({
      sessionId: "bsn_1",
      surfaceId: "tab_1",
      mode: "control",
      viewLongSide: 1280,
      callbacks: v.callbacks,
    });
    h.open();
    h.deliver(open(6, h.lastRequestId()));
    h.deliver(frame(6, 1, true));
    handle.decoded(v.frames[0]!);
    h.client.pause();
    expect(v.last()).toEqual({ phase: "connecting", stale: true });
    vi.advanceTimersByTime(60_000);
    expect(v.last()).toEqual({ phase: "connecting", stale: true });
    h.client.resume();
    expect(h.connects).toBe(2);
    h.open();
    expect(h.of(MediaRecordType.SUBSCRIBE)).toHaveLength(2);
    vi.advanceTimersByTime(6_000);
    expect(v.last()).toEqual({ phase: "failed", reason: "no-picture", stale: true });
  });
});
