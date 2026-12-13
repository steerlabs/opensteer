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
  type MediaCloseBody,
  type MediaConfigBody,
  type MediaRecord,
  type MediaStreamLifecycleState,
  type MediaSubscribeTarget,
} from "@opensteer/media";
import {
  MediaLinkClient,
  mediaTargetKey,
  type BinaryMediaTransport,
  type BinaryMediaTransportCallbacks,
  type MediaSubscriptionCallbacks,
  type MediaViewState,
} from "./media-link-client.js";

function harness(options?: { readonly idleDisconnectMs?: number }) {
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
    { maxLongSide: 4096, ...options },
  );
  return {
    client,
    sent,
    get readyState() {
      return readyState;
    },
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
  const configs: MediaConfigBody[] = [];
  let posters = 0;
  const callbacks: MediaSubscriptionCallbacks = {
    onState: (state) => states.push(state),
    onFrame: (header) => frames.push(header),
    onConfig: (body) => configs.push(body),
    onPoster: () => (posters += 1),
  };
  return {
    states,
    frames,
    configs,
    callbacks,
    last: () => states.at(-1),
    get posters() {
      return posters;
    },
  };
}

const open = (stream: number, requestId: string) =>
  encodeControlRecord({ type: MediaRecordType.OPEN, stream, body: { requestId } });
const state = (stream: number, value: MediaStreamLifecycleState, reason?: string, epoch = 1) =>
  encodeControlRecord({
    type: MediaRecordType.STATE,
    stream,
    body: { state: value, epoch, ...(reason ? { reason } : {}) },
  });
const config = (stream: number, displayWindow = false) =>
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
      ...(displayWindow ? { displayWindow: true as const } : {}),
    },
  });
const close = (stream: number, body: MediaCloseBody) =>
  encodeControlRecord({ type: MediaRecordType.CLOSE, stream, body });
const tabTarget = (tabId: string): MediaSubscribeTarget => ({
  kind: "display",
  source: { kind: "tab", tabId },
});
const taskTarget = (sessionId: string, appKey?: string): MediaSubscribeTarget => ({
  kind: "display",
  source: { kind: "task-session", sessionId, ...(appKey ? { appKey } : {}) },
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

  it("warms only a transport, sharing overlapping holds until cancellation or expiry", () => {
    const h = harness({ idleDisconnectMs: 15_000 });
    const release = h.client.preconnect();
    h.open();
    vi.advanceTimersByTime(500);
    h.client.preconnect();
    release();
    release();
    expect(h.connects).toBe(1);
    expect(h.client.subscriptionCount).toBe(0);
    expect(h.sent).toEqual([]);
    vi.advanceTimersByTime(14_999);
    expect(h.readyState).toBe("open");
    vi.advanceTimersByTime(1);
    expect(h.readyState).toBe("closed");
    const cancel = h.client.preconnect();
    cancel();
    expect(h.readyState).toBe("closed");
    expect(vi.getTimerCount()).toBe(0);
  });
  it("hands off an in-progress handshake to a real subscription without cutting idle retention short", () => {
    const h = harness({ idleDisconnectMs: 15_000 });
    const release = h.client.preconnect();
    const sub = h.client.subscribe({
      target: tabTarget("warm"),
      mode: "control",
      viewLongSide: 900,
      callbacks: {},
    });
    h.open();
    expect(h.connects).toBe(1);
    expect(h.of(MediaRecordType.SUBSCRIBE)).toHaveLength(1);
    sub.unsubscribe();
    release();
    vi.advanceTimersByTime(14_999);
    expect(h.readyState).toBe("open");
    vi.advanceTimersByTime(1);
    expect(h.readyState).toBe("closed");
  });
  it.each(["pause", "dispose", "close"])("drops transport-only holds on %s", (end) => {
    const h = harness();
    const ended = vi.fn();
    h.client.preconnect(ended);
    h.open();
    if (end === "close") h.drop();
    else if (end === "pause") h.client.pause();
    else h.client.dispose();
    expect(ended).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(h.readyState).toBe("closed");
  });

  it("returns cumulative burst credit at the slower view's progress, including the static tail", () => {
    const h = harness();
    const watch = (consumer: ReturnType<typeof view>) =>
      h.client.subscribe({
        target: tabTarget("shared"),
        mode: "watch",
        viewLongSide: 900,
        callbacks: consumer.callbacks,
      });
    const a = view();
    const b = view();
    const fast = watch(a);
    const slow = watch(b);
    h.open();
    h.deliver(open(7, h.lastRequestId()));
    for (let n = 1; n <= 60; n++) h.deliver(frame(7, n, n === 1));
    fast.acknowledged(a.frames[59]!);
    expect(h.of(MediaRecordType.ACK)).toHaveLength(0);
    slow.acknowledged(b.frames[19]!);
    slow.acknowledged(b.frames[59]!);
    fast.decoded(a.frames[59]!);
    slow.decoded(b.frames[59]!);
    expect(h.of(MediaRecordType.ACK).map((ack) => ack.sequence)).toEqual([20, 60]);
    h.client.dispose();
  });

  it("multiplexes streams, advertises the decode limit and view size, and forwards frames zero-copy", () => {
    const h = harness();
    const a = view();
    const b = view();
    h.client.subscribe({
      target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_a" },
      mode: "control",
      viewLongSide: 1920,
      callbacks: a.callbacks,
    });
    h.open();
    h.client.subscribe({
      target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_b" },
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
      target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_b" },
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
          target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_1" },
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
      target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_1" },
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
      target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_1" },
      mode: "control",
      viewLongSide: 1920,
      callbacks: {},
    });
    expect(h.of(MediaRecordType.SUBSCRIBE).at(-1)?.body.mode).toBe("control");
    expect(v.last()?.stale).toBe(false);
    h.deliver(open(3, h.lastRequestId()));
    expect(v.last()).toEqual({ phase: "connecting", stale: true });
    const acksBefore = h.of(MediaRecordType.ACK).length;
    handle.acknowledged(v.frames[1]!);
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

  it("asks for a keyframe at 1 s and fails at 6 s while frames are ACKed without picture output", () => {
    const h = harness();
    const v = view();
    const handle = h.client.subscribe({
      target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_1" },
      mode: "control",
      viewLongSide: 1280,
      callbacks: v.callbacks,
    });
    h.open();
    h.deliver(open(5, h.lastRequestId()));
    h.deliver(state(5, "starting"));
    h.deliver(frame(5, 1, true));
    handle.acknowledged(v.frames[0]!);
    expect(h.of(MediaRecordType.ACK).map((ack) => ack.sequence)).toEqual([1]);
    expect(v.last()).toEqual({ phase: "connecting", stale: true });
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
    handle.acknowledged(v.frames[1]!);
    expect(v.last()).toEqual({ phase: "failed", reason: "no-picture", stale: true });
    handle.decoded(v.frames[1]!);
    expect(v.last()).toEqual({ phase: "connecting", stale: false });
    vi.advanceTimersByTime(60_000);
    expect(v.last()).toEqual({ phase: "connecting", stale: false });
    expect(h.of(MediaRecordType.KEYREQ)).toHaveLength(1);
  });

  it("rearms KEYREQ on a retryable OPEN while keeping the original no-picture deadline", () => {
    const h = harness();
    const v = view();
    const handle = h.client.subscribe({
      target: tabTarget("tab_w"),
      mode: "watch",
      viewLongSide: 800,
      callbacks: v.callbacks,
    });
    h.open();
    h.deliver(open(5, h.lastRequestId()));
    vi.advanceTimersByTime(1_500);
    h.deliver(close(5, { reason: "producer-lost", code: 1013, tryAgain: true }));
    vi.advanceTimersByTime(500);
    h.deliver(open(6, h.lastRequestId()));
    h.deliver(frame(6, 1, true));
    handle.acknowledged(v.frames[0]!);
    vi.advanceTimersByTime(999);
    expect(h.of(MediaRecordType.KEYREQ).map((request) => request.stream)).toEqual([5]);
    vi.advanceTimersByTime(1);
    expect(h.of(MediaRecordType.KEYREQ).map((request) => request.stream)).toEqual([5, 6]);
    vi.advanceTimersByTime(2_999);
    expect(v.last()).toEqual({ phase: "connecting", stale: true });
    vi.advanceTimersByTime(1);
    expect(v.last()).toEqual({ phase: "failed", reason: "no-picture", stale: true });
  });

  it("reports the Host's failure at once and never runs the watchdog after the first frame", () => {
    const h = harness();
    const v = view();
    const handle = h.client.subscribe({
      target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_1" },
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
      target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_1" },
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
      target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_1" },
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
      target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_1" },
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
      target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_1" },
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
    mainHandle.acknowledged(main.frames[1]!);
    expect(h.of(MediaRecordType.ACK).map((a) => a.sequence)).toEqual([1]);
    thumbHandle.acknowledged(thumb.frames[0]!);
    expect(thumb.last()).toEqual({ phase: "live", stale: true });
    h.deliver(frame(4, 3, true));
    mainHandle.decoded(main.frames[2]!);
    // The thumbnail dropped delta 2 and gets its first picture from keyframe 3.
    thumbHandle.decoded(thumb.frames[1]!);
    expect(thumb.last()).toEqual({ phase: "live", stale: false });
    // Each frame is acknowledged once, after every view finished or skipped it.
    expect(h.of(MediaRecordType.ACK).map((a) => a.sequence)).toEqual([1, 2, 3]);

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
      target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_missing" },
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
      target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_1" },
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
      target: { kind: "browser", sessionId: "bsn_mode", surfaceId: "tab_mode" },
      mode: "watch",
      viewLongSide: 320,
      callbacks: {},
    });
    h.open();
    h.deliver(open(4, h.lastRequestId()));
    const controlSub = h.client.subscribe({
      target: { kind: "browser", sessionId: "bsn_mode", surfaceId: "tab_mode" },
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
      target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_1" },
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

  describe("display targets and aliases", () => {
    it("subscribes a display source, keyed by its source, and passes displayWindow through", () => {
      const h = harness();
      const a = view();
      const b = view();
      const handleA = h.client.subscribe({
        target: tabTarget("tab_w"),
        mode: "watch",
        viewLongSide: 800,
        callbacks: a.callbacks,
      });
      h.open();
      // Another view of the same tab shares the Host subscription; another source does not.
      h.client.subscribe({
        target: tabTarget("tab_w"),
        mode: "watch",
        viewLongSide: 400,
        callbacks: b.callbacks,
      });
      h.client.subscribe({
        target: taskTarget("cus_1", "app"),
        mode: "watch",
        viewLongSide: 400,
        callbacks: {},
      });
      expect(h.of(MediaRecordType.SUBSCRIBE).map((r) => r.body.target)).toEqual([
        { kind: "display", source: { kind: "tab", tabId: "tab_w" } },
        { kind: "display", source: { kind: "task-session", sessionId: "cus_1", appKey: "app" } },
      ]);
      expect(mediaTargetKey(tabTarget("tab_w"))).toBe("display:tab:tab_w");
      expect(mediaTargetKey(taskTarget("cus_1"))).toBe("display:task:cus_1:phone");
      expect(
        mediaTargetKey({
          kind: "display",
          source: { kind: "owner-view", viewId: "cvw_1", generation: 2 },
        }),
      ).toBe("display:owner:cvw_1:2");
      expect(mediaTargetKey({ kind: "browser", sessionId: "bsn_1", surfaceId: "tab_1" })).toBe(
        "bsn_1:tab_1",
      );
      h.deliver(open(7, h.of(MediaRecordType.SUBSCRIBE)[0]!.body.requestId));
      h.deliver(config(7, true));
      expect(a.configs).toEqual([expect.objectContaining({ displayWindow: true })]);
      expect(b.configs).toEqual([expect.objectContaining({ displayWindow: true })]);
      h.deliver(frame(7, 1, true));
      handleA.decoded(a.frames[0]!);
      expect(a.last()).toEqual({ phase: "connecting", stale: false });
    });

    it("attaches an OPEN on a handle already open as another consumer, sharing its frames and state", () => {
      const h = harness();
      const tab = view();
      const task = view();
      const tabHandle = h.client.subscribe({
        target: tabTarget("tab_w"),
        mode: "watch",
        viewLongSide: 800,
        callbacks: tab.callbacks,
      });
      h.open();
      const tabRequest = h.lastRequestId();
      h.deliver(open(7, tabRequest));
      h.deliver(config(7, true));
      h.deliver(state(7, "live"));
      h.deliver(poster(7));
      h.deliver(frame(7, 1, true));
      tabHandle.decoded(tab.frames[0]!);
      expect(h.of(MediaRecordType.ACK).map((a) => a.sequence)).toEqual([1]);

      // Watch reaches the same window by its task session: the Home answers on handle 7.
      const taskHandle = h.client.subscribe({
        target: taskTarget("cus_1", "app"),
        mode: "watch",
        viewLongSide: 1600,
        callbacks: task.callbacks,
      });
      const taskRequest = h.lastRequestId();
      expect(taskRequest).not.toBe(tabRequest);
      h.deliver(open(7, taskRequest));
      expect(taskHandle.stream).toBe(7);
      // The handle's CONFIG, STATE and poster stand for the alias, a keyframe paints it, and the
      // handle is asked once for the larger view.
      expect(task.configs).toEqual([expect.objectContaining({ displayWindow: true })]);
      expect(task.posters).toBe(1);
      expect(task.last()).toEqual({ phase: "live", stale: true });
      expect(h.of(MediaRecordType.KEYREQ)).toEqual([
        { type: MediaRecordType.KEYREQ, stream: 7, epoch: 1 },
      ]);
      expect(h.of(MediaRecordType.RATE)).toEqual([
        expect.objectContaining({ stream: 7, maxLongSide: 1600 }),
      ]);
      expect(tab.last()).toEqual({ phase: "live", stale: false });

      // Every frame reaches both consumers once, and is acknowledged once, after both.
      h.deliver(frame(7, 2, true));
      expect(tab.frames.map((f) => f.sequence)).toEqual([1, 2]);
      expect(task.frames.map((f) => f.sequence)).toEqual([2]);
      tabHandle.acknowledged(tab.frames[1]!);
      expect(h.of(MediaRecordType.ACK).map((a) => a.sequence)).toEqual([1]);
      taskHandle.acknowledged(task.frames[0]!);
      expect(h.of(MediaRecordType.ACK).map((a) => a.sequence)).toEqual([1, 2]);
      expect(task.last()).toEqual({ phase: "live", stale: true });
      taskHandle.decoded(task.frames[0]!);
      expect(task.last()).toEqual({ phase: "live", stale: false });
      expect(h.of(MediaRecordType.ACK).map((a) => a.sequence)).toEqual([1, 2]);

      // A late picture must never move a local consumer's cumulative credit backwards.
      h.deliver(frame(7, 3));
      tabHandle.acknowledged(tab.frames[2]!);
      tabHandle.decoded(tab.frames[1]!);
      taskHandle.acknowledged(task.frames[1]!);
      expect(h.of(MediaRecordType.ACK).map((a) => a.sequence)).toEqual([1, 2, 3]);

      // STATE and posters reach every consumer.
      h.deliver(state(7, "starting"));
      expect(tab.last()).toEqual({ phase: "connecting", stale: false });
      expect(task.last()).toEqual({ phase: "connecting", stale: false });
      h.deliver(poster(7));
      expect([tab.posters, task.posters]).toEqual([2, 2]);

      // The Home ends the task alias alone, releasing the credit it was still holding.
      h.deliver(frame(7, 4));
      tabHandle.acknowledged(tab.frames[3]!);
      expect(h.of(MediaRecordType.ACK).map((a) => a.sequence)).toEqual([1, 2, 3]);
      h.deliver(
        close(7, {
          requestId: taskRequest,
          reason: "window-not-current",
          code: 1013,
          tryAgain: true,
        }),
      );
      expect(task.last()).toEqual({ phase: "connecting", stale: true });
      expect(tab.last()).toEqual({ phase: "connecting", stale: false });
      expect(tab.frames.map((f) => f.sequence)).toEqual([1, 2, 3, 4]);
      expect(task.frames.map((f) => f.sequence)).toEqual([2, 3, 4]);
      expect(h.of(MediaRecordType.ACK).map((a) => a.sequence)).toEqual([1, 2, 3, 4]);
      // It subscribes again by its own source, and the Home resolves it again.
      vi.advanceTimersByTime(250);
      expect(h.of(MediaRecordType.SUBSCRIBE).at(-1)?.body.target).toEqual(
        taskTarget("cus_1", "app"),
      );
      expect(h.of(MediaRecordType.UNSUBSCRIBE)).toEqual([]);
      h.deliver(open(7, h.lastRequestId()));

      // Unsubscribing one consumer ends its request id alone; the handle stays for the other.
      tabHandle.unsubscribe();
      expect(h.of(MediaRecordType.UNSUBSCRIBE)).toEqual([
        {
          type: MediaRecordType.UNSUBSCRIBE,
          stream: 7,
          body: { stream: 7, requestId: tabRequest },
        },
      ]);
      h.deliver(frame(7, 5, true));
      expect(task.frames.map((f) => f.sequence)).toEqual([2, 3, 4, 5]);
      expect(tab.frames.map((f) => f.sequence)).toEqual([1, 2, 3, 4]);
      taskHandle.decoded(task.frames[3]!);
      expect(h.of(MediaRecordType.ACK).map((a) => a.sequence)).toEqual([1, 2, 3, 4, 5]);

      // The handle's state goes with its last consumer: a later subscription opened on the same
      // handle number replays nothing of it.
      taskHandle.unsubscribe();
      const later = view();
      h.client.subscribe({
        target: tabTarget("tab_other"),
        mode: "watch",
        viewLongSide: 800,
        callbacks: later.callbacks,
      });
      h.open();
      h.deliver(open(7, h.lastRequestId()));
      expect(later.configs).toEqual([]);
      expect(later.posters).toBe(0);
      expect(later.last()).toEqual({ phase: "connecting", stale: true });
    });

    it("ends every consumer of a handle on a CLOSE that names only the handle", () => {
      const h = harness();
      const a = view();
      const b = view();
      h.client.subscribe({
        target: tabTarget("tab_w"),
        mode: "watch",
        viewLongSide: 800,
        callbacks: a.callbacks,
      });
      h.open();
      h.deliver(open(7, h.lastRequestId()));
      h.client.subscribe({
        target: taskTarget("cus_1", "app"),
        mode: "watch",
        viewLongSide: 800,
        callbacks: b.callbacks,
      });
      h.deliver(open(7, h.lastRequestId()));
      h.deliver(close(7, { reason: "producer-gone", code: 4004 }));
      expect(a.last()).toEqual({ phase: "failed", reason: "producer-gone", stale: true });
      expect(b.last()).toEqual({ phase: "failed", reason: "producer-gone", stale: true });
      h.deliver(frame(7, 1, true));
      expect([a.frames, b.frames]).toEqual([[], []]);
    });

    it("reads protected as no picture and no error: poster purged, no watchdog, no Retry", () => {
      const h = harness();
      const v = view();
      const handle = h.client.subscribe({
        target: tabTarget("tab_w"),
        mode: "watch",
        viewLongSide: 800,
        callbacks: v.callbacks,
      });
      h.open();
      h.deliver(open(7, h.lastRequestId()));
      h.deliver(state(7, "live"));
      h.deliver(poster(7));
      h.deliver(frame(7, 1, true));
      handle.decoded(v.frames[0]!);
      expect(v.last()).toEqual({ phase: "live", stale: false });

      h.deliver(state(7, "protected", "minimized"));
      // The picture on screen may not be shown any more: the view is stale and clears it.
      expect(v.last()).toEqual({ phase: "protected", reason: "minimized", stale: true });
      vi.advanceTimersByTime(60_000);
      expect(v.last()).toEqual({ phase: "protected", reason: "minimized", stale: true });
      expect(h.of(MediaRecordType.KEYREQ)).toEqual([]);
      // A view mounted onto it gets no poster and subscribes nothing again.
      const joined = view();
      h.client.subscribe({
        target: tabTarget("tab_w"),
        mode: "watch",
        viewLongSide: 800,
        callbacks: joined.callbacks,
      });
      expect(joined.posters).toBe(0);
      expect(joined.last()).toEqual({ phase: "protected", reason: "minimized", stale: true });
      expect(h.of(MediaRecordType.SUBSCRIBE)).toHaveLength(1);

      // The window is back: the next decoded frame shows it.
      h.deliver(state(7, "live"));
      expect(v.last()).toEqual({ phase: "live", stale: true });
      h.deliver(frame(7, 2, true));
      handle.decoded(v.frames[1]!);
      expect(v.last()).toEqual({ phase: "live", stale: false });
    });

    it("returns credit for pre-protection frames while waiting for a new picture", () => {
      const h = harness();
      const v = view();
      const handle = h.client.subscribe({
        target: tabTarget("tab_w"),
        mode: "watch",
        viewLongSide: 800,
        callbacks: v.callbacks,
      });
      h.open();
      h.deliver(open(7, h.lastRequestId()));
      h.deliver(state(7, "live"));
      h.deliver(frame(7, 1, true));
      handle.decoded(v.frames[0]!);
      h.deliver(frame(7, 2));
      h.deliver(frame(7, 3));

      const acked = () => h.of(MediaRecordType.ACK).map(({ epoch, sequence }) => [epoch, sequence]);
      h.deliver(state(7, "protected", "minimized"));
      handle.acknowledged(v.frames[1]!);
      expect(acked()).toEqual([
        [1, 1],
        [1, 2],
      ]);

      h.deliver(state(7, "starting", undefined, 2));
      handle.decoded(readFrameHeader(frame(9, 3)));
      expect(acked()).toEqual([
        [1, 1],
        [1, 2],
      ]);
      handle.decoded(v.frames[2]!);
      expect(v.last()).toEqual({ phase: "connecting", stale: true });
      expect(acked()).toEqual([
        [1, 1],
        [1, 2],
        [1, 3],
      ]);

      h.deliver(frame(7, 1, true, 2));
      handle.decoded(v.frames[3]!);
      expect(v.last()).toEqual({ phase: "connecting", stale: false });
      expect(acked()).toEqual([
        [1, 1],
        [1, 2],
        [1, 3],
        [2, 1],
      ]);
    });

    it("reads a display's asleep reasons as asleep, never as another failure", () => {
      const h = harness();
      const v = view();
      h.client.subscribe({
        target: tabTarget("tab_w"),
        mode: "watch",
        viewLongSide: 800,
        callbacks: v.callbacks,
      });
      h.open();
      h.deliver(open(7, h.lastRequestId()));
      h.deliver(state(7, "asleep", "window-not-current"));
      expect(v.last()).toEqual({ phase: "failed", reason: "asleep", stale: true });
    });

    it("asks for a view's new size once the Home opens the subscription it resized during", () => {
      const h = harness();
      const handle = h.client.subscribe({
        target: tabTarget("tab_w"),
        mode: "watch",
        viewLongSide: 800,
        callbacks: {},
      });
      h.open();
      handle.setViewLongSide(1200);
      expect(h.of(MediaRecordType.RATE)).toEqual([]);
      h.deliver(open(7, h.lastRequestId()));
      expect(h.of(MediaRecordType.RATE)).toEqual([
        expect.objectContaining({ stream: 7, maxLongSide: 1200 }),
      ]);
    });

    it("ends the request the Home still holds before subscribing again in place", () => {
      const h = harness();
      h.client.subscribe({
        target: tabTarget("tab_w"),
        mode: "watch",
        viewLongSide: 800,
        callbacks: {},
      });
      h.open();
      const first = h.lastRequestId();
      h.deliver(open(7, first));
      h.client.subscribe({
        target: tabTarget("tab_w"),
        mode: "control",
        viewLongSide: 800,
        callbacks: {},
      });
      expect(h.sent.slice(-2)).toEqual([
        { type: MediaRecordType.UNSUBSCRIBE, stream: 7, body: { stream: 7, requestId: first } },
        expect.objectContaining({
          type: MediaRecordType.SUBSCRIBE,
          body: expect.objectContaining({ mode: "control" }),
        }),
      ]);
    });

    it("discards an idle socket on forced reconnect and dials on the next subscription", () => {
      const h = harness({ idleDisconnectMs: 15_000 });
      const subscribe = () =>
        h.client.subscribe({
          target: tabTarget("tab_idle"),
          mode: "control",
          viewLongSide: 1200,
          callbacks: {},
        });
      const first = subscribe();
      h.open();
      first.unsubscribe();
      h.client.reconnect();
      expect(h.connects).toBe(1);
      const second = subscribe();
      expect(h.connects).toBe(2);
      h.open();
      expect(h.of(MediaRecordType.SUBSCRIBE)).toHaveLength(2);
      second.unsubscribe();
      h.client.pause();
    });

    it("keeps an idle transport warm during idleDisconnectMs across quick tab switches", () => {
      const h = harness({ idleDisconnectMs: 15_000 });
      const first = h.client.subscribe({
        target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_1" },
        mode: "control",
        viewLongSide: 1200,
        callbacks: {},
      });
      h.open();
      expect(h.connects).toBe(1);
      first.unsubscribe();

      // Re-subscribing within the idle window reuses the warm socket (0 reconnects).
      vi.advanceTimersByTime(5_000);
      const second = h.client.subscribe({
        target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_2" },
        mode: "control",
        viewLongSide: 1200,
        callbacks: {},
      });
      expect(h.connects).toBe(1);
      expect(h.of(MediaRecordType.SUBSCRIBE)).toHaveLength(2);

      // Letting the full idle window elapse closes the socket cleanly.
      second.unsubscribe();
      vi.advanceTimersByTime(15_000);
      const third = h.client.subscribe({
        target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_3" },
        mode: "control",
        viewLongSide: 1200,
        callbacks: {},
      });
      expect(h.connects).toBe(2);
      third.unsubscribe();
      h.client.pause();
    });
  });
});
