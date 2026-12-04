import { describe, expect, it, vi } from "vitest";
import {
  MediaCodec,
  MediaFrameFlags,
  MediaRecordType,
  decodeMediaRecord,
  encodeControlRecord,
  encodeFrameRecord,
} from "@opensteer/media";
import {
  MediaLinkClient,
  type BinaryMediaTransport,
  type BinaryMediaTransportCallbacks,
  type MediaSubscriptionStatus,
} from "./media-link-client.js";

describe("MediaLinkClient", () => {
  it("multiplexes streams, forwards frames zero-copy, and re-subscribes with have=(epoch,seq) after reconnect", async () => {
    const sent: Uint8Array[] = [];
    let currentCallbacks: BinaryMediaTransportCallbacks | null = null;
    let readyState: BinaryMediaTransport["readyState"] = "connecting";
    let connects = 0;

    const client = new MediaLinkClient((callbacks) => {
      connects += 1;
      currentCallbacks = callbacks;
      readyState = "open";
      queueMicrotask(() => callbacks.onOpen());
      return {
        get readyState() {
          return readyState;
        },
        send(record) {
          sent.push(record);
        },
        close() {
          readyState = "closed";
        },
      };
    });

    const statuses: MediaSubscriptionStatus[] = [];
    const sequences: number[] = [];
    const sub = client.subscribe({
      sessionId: "bsn_1",
      surfaceId: "tab_1",
      mode: "control",
      maxLongSide: 1920,
      callbacks: {
        onStatus: (s) => statuses.push(s),
        onFrame: (h) => sequences.push(h.sequence),
      },
    });

    await vi.waitFor(() => {
      expect(sent.length).toBeGreaterThanOrEqual(1);
    });
    expect(connects).toBe(1);
    const firstSub = decodeMediaRecord(sent[0]!);
    expect(firstSub.type).toBe(MediaRecordType.SUBSCRIBE);
    if (firstSub.type !== MediaRecordType.SUBSCRIBE) throw new Error("expected SUBSCRIBE");
    expect(firstSub.body.have).toBeUndefined();

    // Host sends OPEN + STATE live + FRAME(epoch=2, seq=15)
    currentCallbacks!.onMessage(
      encodeControlRecord({
        type: MediaRecordType.OPEN,
        stream: 7,
        body: {
          requestId: firstSub.body.requestId,
          sessionId: "bsn_1",
          surfaceId: "tab_1",
          instanceId: "inst-1",
        },
      }),
    );
    currentCallbacks!.onMessage(
      encodeControlRecord({
        type: MediaRecordType.STATE,
        stream: 7,
        body: { state: "live", epoch: 2 },
      }),
    );
    currentCallbacks!.onMessage(
      encodeFrameRecord(
        {
          flags: MediaFrameFlags.KEY,
          codec: MediaCodec.H264_ANNEX_B,
          stream: 7,
          epoch: 2,
          sequence: 15,
          keySequence: 15,
          ptsMicros: 1_000,
          width: 1280,
          height: 720,
        },
        new Uint8Array([0, 0, 0, 1, 0x65, 0xaa]),
      ),
    );
    expect(sequences).toEqual([15]);
    expect(statuses).toContain("live");

    // Viewer sends ACK -> compact 16B binary ACK
    sub.sendAck(2, 15);
    expect(decodeMediaRecord(sent[sent.length - 1]!)).toEqual({
      type: MediaRecordType.ACK,
      stream: 7,
      epoch: 2,
      sequence: 15,
    });

    // Drop transport -> client reconnects and automatically sends have={epoch:2, sequence:15}!
    readyState = "closed";
    currentCallbacks!.onClose(1006, "network dropped");
    const beforeReconnect = sent.length;
    client.reconnect();
    await vi.waitFor(() => {
      expect(sent.length).toBeGreaterThan(beforeReconnect);
    });
    expect(connects).toBe(2);
    const resub = decodeMediaRecord(sent[sent.length - 1]!);
    expect(resub.type).toBe(MediaRecordType.SUBSCRIBE);
    if (resub.type !== MediaRecordType.SUBSCRIBE) throw new Error("expected SUBSCRIBE");
    expect(resub.body.have).toEqual({ epoch: 2, sequence: 15, instanceId: "inst-1" });

    sub.unsubscribe();
    client.dispose();
  });

  it("P0-8 & P0-6: fans out duplicate target subscriptions without cancelling active viewer and auto-resubscribes on retryable CLOSE", async () => {
    const sent: Uint8Array[] = [];
    let currentCallbacks: BinaryMediaTransportCallbacks | null = null;
    const client = new MediaLinkClient((callbacks) => {
      currentCallbacks = callbacks;
      queueMicrotask(() => callbacks.onOpen());
      return {
        readyState: "open",
        send: (record) => sent.push(record),
        close: () => undefined,
      };
    });

    const framesA: number[] = [];
    const framesB: number[] = [];
    const statusesA: MediaSubscriptionStatus[] = [];

    const subA = client.subscribe({
      sessionId: "bsn_1",
      surfaceId: "tab_1",
      mode: "control",
      maxLongSide: 1920,
      callbacks: {
        onStatus: (s) => statusesA.push(s),
        onFrame: (h) => framesA.push(h.sequence),
      },
    });
    const subB = client.subscribe({
      sessionId: "bsn_1",
      surfaceId: "tab_1",
      mode: "watch",
      maxLongSide: 640,
      callbacks: {
        onFrame: (h) => framesB.push(h.sequence),
      },
    });

    await vi.waitFor(() => {
      expect(sent.length).toBeGreaterThanOrEqual(1);
    });
    // Only ONE SUBSCRIBE was sent to the Host for both local subscribers!
    const subscribes = sent
      .map((b) => decodeMediaRecord(b))
      .filter((r) => r.type === MediaRecordType.SUBSCRIBE);
    expect(subscribes).toHaveLength(1);
    const reqId =
      subscribes[0]!.type === MediaRecordType.SUBSCRIBE ? subscribes[0]!.body.requestId : "";

    currentCallbacks!.onMessage(
      encodeControlRecord({
        type: MediaRecordType.OPEN,
        stream: 3,
        body: { requestId: reqId, sessionId: "bsn_1", surfaceId: "tab_1", instanceId: "inst-2" },
      }),
    );
    currentCallbacks!.onMessage(
      encodeFrameRecord(
        {
          flags: MediaFrameFlags.KEY,
          codec: MediaCodec.H264_ANNEX_B,
          stream: 3,
          epoch: 1,
          sequence: 1,
          keySequence: 1,
          ptsMicros: 1_000,
          width: 1280,
          height: 720,
        },
        new Uint8Array([0, 0, 0, 1, 0x65]),
      ),
    );
    expect(framesA).toEqual([1]);
    expect(framesB).toEqual([1]);

    // Unsubscribing watch thumbnail subB does NOT send UNSUBSCRIBE or orphan subA!
    subB.unsubscribe();
    expect(
      sent.map((b) => decodeMediaRecord(b)).filter((r) => r.type === MediaRecordType.UNSUBSCRIBE),
    ).toHaveLength(0);

    // Retryable CLOSE (slow-viewer / tryAgain) triggers automatic resubscribe without `have`.
    const sentBeforeClose = sent.length;
    currentCallbacks!.onMessage(
      encodeControlRecord({
        type: MediaRecordType.CLOSE,
        stream: 3,
        body: { reason: "slow-viewer", code: 1013, tryAgain: true },
      }),
    );
    expect(statusesA.at(-1)).toBe("connecting");
    await vi.waitFor(() => {
      const afterClose = sent.slice(sentBeforeClose).map((b) => decodeMediaRecord(b));
      const retrySub = afterClose.find((r) => r.type === MediaRecordType.SUBSCRIBE);
      expect(retrySub?.type).toBe(MediaRecordType.SUBSCRIBE);
      if (retrySub?.type === MediaRecordType.SUBSCRIBE) {
        expect(retrySub.body.have).toBeUndefined();
      }
    });

    subA.unsubscribe();
    client.dispose();
  });

  it("P1-9: maps pre-OPEN CLOSE(stream=0, requestId) back to the pending subscription", async () => {
    const sent: Uint8Array[] = [];
    let currentCallbacks: BinaryMediaTransportCallbacks | null = null;
    const client = new MediaLinkClient((callbacks) => {
      currentCallbacks = callbacks;
      queueMicrotask(() => callbacks.onOpen());
      return {
        readyState: "open",
        send: (record) => sent.push(record),
        close: () => undefined,
      };
    });

    const statuses: Array<{ status: MediaSubscriptionStatus; reason?: string }> = [];
    const sub = client.subscribe({
      sessionId: "bsn_1",
      surfaceId: "tab_missing",
      mode: "control",
      callbacks: {
        onStatus: (status, reason) => statuses.push({ status, ...(reason ? { reason } : {}) }),
      },
    });
    await vi.waitFor(() => {
      expect(sent.length).toBeGreaterThanOrEqual(1);
    });
    const first = decodeMediaRecord(sent[0]!);
    const reqId = first.type === MediaRecordType.SUBSCRIBE ? first.body.requestId : "";

    currentCallbacks!.onMessage(
      encodeControlRecord({
        type: MediaRecordType.CLOSE,
        stream: 0,
        body: { requestId: reqId, code: 4003, reason: "Tab not found" },
      }),
    );
    expect(statuses.at(-1)).toEqual({ status: "unavailable", reason: "Tab not found" });

    sub.unsubscribe();
    client.dispose();
  });

  it("enters update-required state on close code 4010 and stops reconnecting", async () => {
    let callbacks!: BinaryMediaTransportCallbacks;
    let connects = 0;
    const client = new MediaLinkClient((cb) => {
      connects += 1;
      callbacks = cb;
      return { readyState: "open", send: () => undefined, close: () => undefined };
    });

    const statuses: MediaSubscriptionStatus[] = [];
    client.subscribe({
      sessionId: "bsn_1",
      surfaceId: "tab_1",
      mode: "watch",
      callbacks: { onStatus: (s) => statuses.push(s) },
    });
    callbacks.onClose(4010, "Update required");
    expect(statuses[statuses.length - 1]).toBe("update-required");
    client.reconnect();
    expect(connects).toBe(1);
    client.dispose();
  });

  it("fires onStreamReset on CLOSE and on OPEN with a new instanceId so decoders clear stale dedupe cursors", async () => {
    const sent: Uint8Array[] = [];
    let currentCallbacks: BinaryMediaTransportCallbacks | null = null;
    const client = new MediaLinkClient((callbacks) => {
      currentCallbacks = callbacks;
      queueMicrotask(() => callbacks.onOpen());
      return {
        readyState: "open",
        send: (record) => sent.push(record),
        close: () => undefined,
      };
    });

    let resets = 0;
    const sub = client.subscribe({
      sessionId: "bsn_1",
      surfaceId: "tab_1",
      mode: "control",
      callbacks: {
        onStreamReset: () => {
          resets += 1;
        },
      },
    });
    await vi.waitFor(() => expect(sent.length).toBeGreaterThanOrEqual(1));
    const req1 = decodeMediaRecord(sent[0]!);
    const reqId1 = req1.type === MediaRecordType.SUBSCRIBE ? req1.body.requestId : "";

    // Open instance A.
    currentCallbacks!.onMessage(
      encodeControlRecord({
        type: MediaRecordType.OPEN,
        stream: 1,
        body: { requestId: reqId1, instanceId: "inst-A" },
      }),
    );
    expect(resets).toBe(0);

    // Re-open with same instanceId -> no reset (delta resume stays intact).
    currentCallbacks!.onMessage(
      encodeControlRecord({
        type: MediaRecordType.OPEN,
        stream: 1,
        body: { requestId: reqId1, instanceId: "inst-A" },
      }),
    );
    expect(resets).toBe(0);

    // Re-open with a new instanceId -> fires onStreamReset!
    currentCallbacks!.onMessage(
      encodeControlRecord({
        type: MediaRecordType.OPEN,
        stream: 2,
        body: { requestId: reqId1, instanceId: "inst-B" },
      }),
    );
    expect(resets).toBe(1);

    // Retryable CLOSE -> fires onStreamReset!
    currentCallbacks!.onMessage(
      encodeControlRecord({
        type: MediaRecordType.CLOSE,
        stream: 2,
        body: { code: 1013, reason: "producer-lost", tryAgain: true },
      }),
    );
    expect(resets).toBe(2);

    sub.unsubscribe();
    client.dispose();
  });

  it("P2-1: re-sends SUBSCRIBE when effective mode upgrades watch->control on join and downgrades control->watch on leave", async () => {
    const sent: Uint8Array[] = [];
    let currentCallbacks: BinaryMediaTransportCallbacks | null = null;
    const client = new MediaLinkClient((callbacks) => {
      currentCallbacks = callbacks;
      queueMicrotask(() => callbacks.onOpen());
      return {
        readyState: "open",
        send: (record) => sent.push(record),
        close: () => undefined,
      };
    });

    const watchSub = client.subscribe({
      sessionId: "bsn_mode",
      surfaceId: "tab_mode",
      mode: "watch",
      maxLongSide: 320,
      callbacks: {},
    });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const sub1 = decodeMediaRecord(sent[0]!);
    expect(sub1.type).toBe(MediaRecordType.SUBSCRIBE);
    if (sub1.type !== MediaRecordType.SUBSCRIBE) throw new Error("expected SUBSCRIBE");
    expect(sub1.body.mode).toBe("watch");
    expect(sub1.body.maxLongSide).toBe(320);

    // Host opens stream and delivers frame 1 so `have` is populated.
    currentCallbacks!.onMessage(
      encodeControlRecord({
        type: MediaRecordType.OPEN,
        stream: 4,
        body: { requestId: sub1.body.requestId, instanceId: "inst-mode" },
      }),
    );
    currentCallbacks!.onMessage(
      encodeFrameRecord(
        {
          flags: MediaFrameFlags.KEY,
          codec: MediaCodec.H264_ANNEX_B,
          stream: 4,
          epoch: 1,
          sequence: 1,
          keySequence: 1,
          ptsMicros: 1_000,
          width: 320,
          height: 200,
        },
        new Uint8Array([0, 0, 0, 1, 0x65]),
      ),
    );

    // Control viewer joins -> re-sends SUBSCRIBE upgrading mode to "control" (without `have` so it gets GOP replay).
    const controlSub = client.subscribe({
      sessionId: "bsn_mode",
      surfaceId: "tab_mode",
      mode: "control",
      maxLongSide: 1920,
      callbacks: {},
    });
    const sub2 = decodeMediaRecord(sent[sent.length - 1]!);
    expect(sub2.type).toBe(MediaRecordType.SUBSCRIBE);
    if (sub2.type !== MediaRecordType.SUBSCRIBE) throw new Error("expected SUBSCRIBE");
    expect(sub2.body.mode).toBe("control");
    expect(sub2.body.maxLongSide).toBe(1920);
    expect(sub2.body.have).toBeUndefined();

    // Control viewer leaves while watch remains -> re-sends SUBSCRIBE downgrading mode back to "watch" with `have`.
    controlSub.unsubscribe();
    const sub3 = decodeMediaRecord(sent[sent.length - 1]!);
    expect(sub3.type).toBe(MediaRecordType.SUBSCRIBE);
    if (sub3.type !== MediaRecordType.SUBSCRIBE) throw new Error("expected SUBSCRIBE");
    expect(sub3.body.mode).toBe("watch");
    expect(sub3.body.maxLongSide).toBe(320);
    expect(sub3.body.have).toEqual({ epoch: 1, sequence: 1, instanceId: "inst-mode" });

    // Last watch subscriber leaves -> sends UNSUBSCRIBE.
    watchSub.unsubscribe();
    const unsub = decodeMediaRecord(sent[sent.length - 1]!);
    expect(unsub.type).toBe(MediaRecordType.UNSUBSCRIBE);
    client.dispose();
  });

  it("fires onCaughtUp on STATE live with caughtUp:true and clears have when a fresh listener joins during reconnect", async () => {
    const sent: Uint8Array[] = [];
    let currentCallbacks: BinaryMediaTransportCallbacks | null = null;
    let readyState: BinaryMediaTransport["readyState"] = "connecting";
    const client = new MediaLinkClient(
      (callbacks) => {
        currentCallbacks = callbacks;
        readyState = "open";
        queueMicrotask(() => callbacks.onOpen());
        return {
          get readyState() {
            return readyState;
          },
          send: (record) => sent.push(record),
          close: () => {
            readyState = "closed";
          },
        };
      },
      { autoReconnect: false },
    );

    const caughtUpEpochs: number[] = [];
    const sub1 = client.subscribe({
      sessionId: "bsn_cu",
      surfaceId: "tab_cu",
      mode: "watch",
      callbacks: {
        onCaughtUp: (epoch) => caughtUpEpochs.push(epoch),
      },
    });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const req1 = decodeMediaRecord(sent[0]!);
    if (req1.type !== MediaRecordType.SUBSCRIBE) throw new Error("expected SUBSCRIBE");

    currentCallbacks!.onMessage(
      encodeControlRecord({
        type: MediaRecordType.OPEN,
        stream: 5,
        body: { requestId: req1.body.requestId, instanceId: "inst-cu" },
      }),
    );
    currentCallbacks!.onMessage(
      encodeFrameRecord(
        {
          flags: MediaFrameFlags.KEY,
          codec: MediaCodec.H264_ANNEX_B,
          stream: 5,
          epoch: 4,
          sequence: 9,
          keySequence: 9,
          ptsMicros: 1_000,
          width: 1280,
          height: 800,
        },
        new Uint8Array([0, 0, 0, 1, 0x65]),
      ),
    );

    // Plain STATE live without caughtUp does not fire onCaughtUp.
    currentCallbacks!.onMessage(
      encodeControlRecord({
        type: MediaRecordType.STATE,
        stream: 5,
        body: { state: "live", epoch: 4 },
      }),
    );
    expect(caughtUpEpochs).toEqual([]);

    // STATE live with caughtUp: true fires onCaughtUp(4).
    currentCallbacks!.onMessage(
      encodeControlRecord({
        type: MediaRecordType.STATE,
        stream: 5,
        body: { state: "live", epoch: 4, caughtUp: true },
      }),
    );
    expect(caughtUpEpochs).toEqual([4]);

    // While disconnected (have preserved from sub1), a brand-new listener joins -> must omit have on reconnect!
    readyState = "closed";
    currentCallbacks!.onClose(1006, "drop");
    const sub2 = client.subscribe({
      sessionId: "bsn_cu",
      surfaceId: "tab_cu",
      mode: "watch",
      callbacks: {},
    });
    const beforeReconnect = sent.length;
    client.nudgeReconnect();
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(beforeReconnect));
    const resub = decodeMediaRecord(sent[sent.length - 1]!);
    expect(resub.type).toBe(MediaRecordType.SUBSCRIBE);
    if (resub.type !== MediaRecordType.SUBSCRIBE) throw new Error("expected SUBSCRIBE");
    expect(resub.body.have).toBeUndefined();

    sub1.unsubscribe();
    sub2.unsubscribe();
    client.dispose();
  });
});
