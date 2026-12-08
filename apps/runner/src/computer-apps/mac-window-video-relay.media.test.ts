import { EventEmitter } from "node:events";
import { createId } from "@opensteer/core";
import {
  MediaCodec,
  MediaFrameFlags,
  MediaPosterMime,
  MediaRecordType,
  decodeMediaRecord,
  encodeAckRecord,
  encodeControlRecord,
  encodeKeyReqRecord,
  encodeRateRecord,
  type MediaRecord,
} from "@opensteer/media";
import {
  DisplaySourceSchema,
  DisplayStreamIdSchema,
  HostIntegrationsDisplayResolveSchema,
  HostIntegrationsMediaDemandSchema,
  HostIntegrationsMediaRefreshSchema,
  HostIntegrationsMediaStartSchema,
  HostIntegrationsMediaStopSchema,
  RunnerAuxiliaryFrameFenceSchema,
  encodeDisplayMediaFrame,
  encodeMacVideoPoster,
} from "@opensteer/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComputerUseBridgeError } from "./computer-use-bridge-client.js";
import {
  MacWindowVideoRelay,
  type MacVideoEvent,
  type MacVideoHelper,
  type MacVideoUplink,
} from "./mac-window-video-relay.js";

const fence = RunnerAuxiliaryFrameFenceSchema.parse({
  runnerId: createId("runner"),
  bootId: "rbt_00000000-0000-4000-8000-000000000001",
  connectionId: "rcn_00000000-0000-4000-8000-000000000002",
  connectionLeaseId: "rls_00000000-0000-4000-8000-000000000003",
  auxiliaryStreamId: "rax_00000000-0000-4000-8000-000000000004",
  connectionGeneration: 1,
  module: "integrations",
});
const owner = DisplaySourceSchema.parse({
  kind: "owner-view",
  viewId: "cvw_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  generation: 1,
});
const task = DisplaySourceSchema.parse({
  kind: "task-session",
  sessionId: "cus_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
});
const streamId = DisplayStreamIdSchema.parse("dsp_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
const handle = 41;
const bindingId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const windowId = "win_00000000-0000-4000-8000-000000000042";

/** The helper's attachment socket as the relay sees it. */
class FakeAttachment extends EventEmitter {
  readyState = 1;
  readonly acks: number[] = [];
  terminated = false;
  send(raw: string): void {
    const parsed = JSON.parse(raw) as { type: string; sequence: number };
    expect(parsed.type).toBe("display.ack");
    this.acks.push(parsed.sequence);
  }
  terminate(): void {
    this.terminated = true;
    this.readyState = 3;
  }
  frame(
    generation: number,
    sequence: number,
    key: boolean,
    size: { width: number; height: number } = { width: 640, height: 400 },
  ): void {
    this.emit(
      "message",
      Buffer.from(
        encodeDisplayMediaFrame(
          {
            streamId,
            generation,
            sequence,
            ptsUs: sequence * 1_000,
            key,
            ...(key ? { codec: "avc1.42E01E" } : {}),
            ...size,
          },
          new Uint8Array([0, 0, 0, 1, key ? 0x65 : 0x41, sequence & 0xff]),
        ),
      ),
      true,
    );
  }
  poster(generation: number): void {
    this.emit(
      "message",
      Buffer.from(
        encodeMacVideoPoster(
          { streamId, generation, poster: "jpeg", width: 320, height: 200 },
          new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
        ),
      ),
      true,
    );
  }
}

interface Call {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

function fakeHelper() {
  const calls: Call[] = [];
  const attachments: FakeAttachment[] = [];
  let videoListener: ((event: unknown) => void) | undefined;
  /** Per-method answers; each call shifts one when present. */
  const answers = new Map<string, Array<() => Promise<unknown>>>();
  const helper = {
    videoRequest: vi.fn(async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      const next = answers.get(method)?.shift();
      if (next) return await next();
      if (method === "display.start")
        return { attachmentToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" };
      if (method === "display.resolve")
        return { target: { kind: "mac-window", bindingId }, windowId };
      return {};
    }),
    openVideoAttachment: vi.fn(() => {
      const attachment = new FakeAttachment();
      attachments.push(attachment);
      return attachment;
    }),
    onVideoEvent: vi.fn((listener: (event: unknown) => void) => {
      videoListener = listener;
      return () => {
        videoListener = undefined;
      };
    }),
    onReadinessChanged: vi.fn(() => () => undefined),
    onGrantsChanged: vi.fn(() => () => undefined),
    revalidateReadiness: vi.fn(async () => undefined),
  };
  return {
    helper: helper as unknown as MacVideoHelper,
    calls,
    attachments,
    answers,
    method: (name: string) => calls.filter((call) => call.method === name),
    state: (params: Record<string, unknown>) =>
      videoListener?.({ kind: "event", event: "display.state", params: { streamId, ...params } }),
  };
}

function fakeUplink() {
  const sent: MediaRecord[] = [];
  const handlers = new Map<number, (record: Uint8Array) => void>();
  const lost = new Set<() => void>();
  const unregistered: number[] = [];
  const uplink: MacVideoUplink & { connected: boolean } = {
    connected: true,
    sendRecord: (record) => {
      if (!uplink.connected) return false;
      sent.push(decodeMediaRecord(record));
      return true;
    },
    registerLocalStream: (stream, onHostControl) => {
      handlers.set(stream, onHostControl);
      return () => {
        handlers.delete(stream);
        unregistered.push(stream);
      };
    },
    onDisconnected: (listener) => {
      lost.add(listener);
      return () => lost.delete(listener);
    },
  };
  return {
    uplink,
    sent,
    unregistered,
    host: (record: Uint8Array) => handlers.get(handle)?.(record),
    registered: () => handlers.has(handle),
    lose: () => {
      uplink.connected = false;
      for (const listener of lost) listener();
    },
  };
}

const relays: MacWindowVideoRelay[] = [];
afterEach(async () => {
  for (const relay of relays.splice(0)) await relay.close();
});

function setup() {
  const helper = fakeHelper();
  const uplink = fakeUplink();
  const events: MacVideoEvent[] = [];
  const relay = new MacWindowVideoRelay(helper.helper, uplink.uplink, async (event) => {
    events.push(event);
  });
  relays.push(relay);
  return { ...helper, ...uplink, events, relay };
}

function start(
  relay: MacWindowVideoRelay,
  overrides: Partial<{ maxBitrate: number | null; sources: unknown[] }> = {},
) {
  relay.handle(
    HostIntegrationsMediaStartSchema.parse({
      ...fence,
      type: "host.integrations.media.start",
      stream: handle,
      streamId,
      target: { kind: "mac-window", bindingId },
      sources: [owner],
      maxLongSide: 1280,
      maxFps: 30,
      maxBitrate: 2_000_000,
      timeoutMs: 5_000,
      ...overrides,
    }),
  );
}

async function started(fixture: ReturnType<typeof setup>): Promise<FakeAttachment> {
  start(fixture.relay);
  await vi.waitFor(() => expect(fixture.attachments).toHaveLength(1));
  return fixture.attachments[0]!;
}

function stop(relay: MacWindowVideoRelay) {
  relay.handle(
    HostIntegrationsMediaStopSchema.parse({
      ...fence,
      type: "host.integrations.media.stop",
      streamId,
    }),
  );
}

function stopped(events: readonly MacVideoEvent[]) {
  return events.filter((event) => event.type === "runner.integrations.media.stopped");
}

function frames(sent: readonly MediaRecord[]) {
  return sent.flatMap((record) => (record.type === MediaRecordType.FRAME ? [record.header] : []));
}

describe("MacWindowVideoRelay on the media uplink", () => {
  it("starts the helper with the Home's capture and opens the stream as H.264", async () => {
    const fixture = setup();
    await started(fixture);
    expect(fixture.method("display.start")[0]?.params).toEqual({
      streamId,
      target: { kind: "mac-window", bindingId },
      sources: [owner],
      maxLongSide: 1280,
      maxFps: 30,
      maxBitrate: 2_000_000,
    });
    expect(fixture.sent).toEqual([
      { type: MediaRecordType.OPEN, stream: handle, body: { codec: MediaCodec.H264_ANNEX_B } },
    ]);
  });

  it("states each generation with one CONFIG before its key, withholds deltas until a key, and drops old generations", async () => {
    const fixture = setup();
    const attachment = await started(fixture);
    attachment.frame(3, 1, false); // A delta before any key: withheld, credit returned at once.
    attachment.frame(3, 2, true);
    attachment.frame(3, 3, false);
    attachment.frame(5, 4, true, { width: 800, height: 500 });
    attachment.frame(3, 5, false); // A late frame of the old generation.
    attachment.frame(5, 6, false);

    expect(fixture.sent.map((record) => record.type)).toEqual([
      MediaRecordType.OPEN,
      MediaRecordType.CONFIG,
      MediaRecordType.FRAME,
      MediaRecordType.FRAME,
      MediaRecordType.CONFIG,
      MediaRecordType.FRAME,
      MediaRecordType.FRAME,
    ]);
    const configs = fixture.sent.filter((record) => record.type === MediaRecordType.CONFIG);
    expect(configs.map((record) => record.body)).toEqual([
      {
        epoch: 3,
        codec: MediaCodec.H264_ANNEX_B,
        viewportWidth: 640,
        viewportHeight: 400,
        captureWidth: 640,
        captureHeight: 400,
        deviceScaleFactor: 1,
        geometryRevision: 3,
        displayWindow: true,
      },
      {
        epoch: 5,
        codec: MediaCodec.H264_ANNEX_B,
        viewportWidth: 800,
        viewportHeight: 500,
        captureWidth: 800,
        captureHeight: 500,
        deviceScaleFactor: 1,
        geometryRevision: 5,
        displayWindow: true,
      },
    ]);
    expect(frames(fixture.sent)).toEqual([
      {
        flags: MediaFrameFlags.KEY,
        codec: MediaCodec.H264_ANNEX_B,
        stream: handle,
        epoch: 3,
        sequence: 2,
        keySequence: 2,
        payloadLength: 6,
        ptsMicros: 2_000,
        width: 640,
        height: 400,
      },
      expect.objectContaining({ flags: 0, epoch: 3, sequence: 3, keySequence: 2 }),
      expect.objectContaining({
        flags: MediaFrameFlags.KEY,
        epoch: 5,
        sequence: 4,
        keySequence: 4,
      }),
      expect.objectContaining({ flags: 0, epoch: 5, sequence: 6, keySequence: 4 }),
    ]);
    // The withheld delta asked the helper for a key; its credit was paid at once.
    expect(fixture.method("display.refresh")).toHaveLength(1);
    expect(attachment.acks).toEqual([1]);
  });

  it("pays the helper's ordered credit for exactly the frame the Home acknowledged", async () => {
    const fixture = setup();
    const attachment = await started(fixture);
    attachment.frame(2, 10, true);
    attachment.frame(2, 11, false);
    attachment.frame(1, 12, false); // Dropped: its credit waits behind 10 and 11.
    expect(attachment.acks).toEqual([]);

    fixture.host(encodeAckRecord(handle, 2, 11));
    expect(attachment.acks).toEqual([]);
    fixture.host(encodeAckRecord(handle, 1, 10)); // Wrong epoch: not that frame.
    expect(attachment.acks).toEqual([]);
    fixture.host(encodeAckRecord(handle, 2, 10));
    expect(attachment.acks).toEqual([10, 11, 12]);
    fixture.host(encodeAckRecord(handle, 2, 10)); // Already paid.
    expect(attachment.acks).toEqual([10, 11, 12]);
  });

  it("asks the helper for a key on KEYREQ and on a frame the uplink did not take", async () => {
    const fixture = setup();
    const attachment = await started(fixture);
    attachment.frame(1, 1, true);
    fixture.host(encodeKeyReqRecord(handle, 1));
    await vi.waitFor(() => expect(fixture.method("display.refresh")).toHaveLength(1));
    expect(fixture.method("display.refresh")[0]?.params).toEqual({ streamId });

    const send = fixture.uplink.sendRecord;
    fixture.uplink.sendRecord = () => false;
    attachment.frame(1, 2, false);
    fixture.uplink.sendRecord = send;
    attachment.frame(1, 3, false); // Withheld until the next key.
    attachment.frame(1, 4, true);
    expect(fixture.method("display.refresh")).toHaveLength(2);
    expect(frames(fixture.sent).map((frame) => frame.sequence)).toEqual([1, 4]);
    fixture.host(encodeAckRecord(handle, 1, 1));
    expect(attachment.acks).toEqual([1, 2, 3]);
  });

  it("coalesces RATE and the Home's demand into one revisioned helper demand", async () => {
    const fixture = setup();
    await started(fixture);
    let release!: () => void;
    fixture.answers.set("display.demand", [
      () => new Promise<unknown>((resolve) => (release = () => resolve({}))),
    ]);
    const demand = (revision: number, body: object) =>
      fixture.relay.handle(
        HostIntegrationsMediaDemandSchema.parse({
          ...fence,
          type: "host.integrations.media.demand",
          streamId,
          revision,
          ...body,
        }),
      );
    demand(1, { sources: [owner, task] });
    await vi.waitFor(() => expect(fixture.method("display.demand")).toHaveLength(1));
    expect(fixture.method("display.demand")[0]?.params).toEqual({
      streamId,
      revision: 1,
      sources: [owner, task],
      maxLongSide: 1280,
      maxBitrate: 2_000_000,
    });

    // While the helper holds that demand, the Home's rate and demand change twice each.
    fixture.host(
      encodeRateRecord({ stream: handle, maxBitrateBps: 900_000, maxFps: 30, maxLongSide: 1600 }),
    );
    fixture.host(
      encodeRateRecord({ stream: handle, maxBitrateBps: 20_000_000, maxFps: 30, maxLongSide: 960 }),
    );
    demand(2, { sources: [], warm: { sources: [owner], durationMs: 1_000 } });
    demand(2, { sources: [task] }); // Stale: the same Home revision again.
    expect(fixture.method("display.demand")).toHaveLength(1);
    release();
    await vi.waitFor(() => expect(fixture.method("display.demand")).toHaveLength(2));
    expect(fixture.method("display.demand")[1]?.params).toEqual({
      streamId,
      revision: 2,
      sources: [],
      warm: { sources: [owner], durationMs: 1_000 },
      maxLongSide: 960,
      maxBitrate: null,
    });

    // A RATE that changes nothing sends nothing.
    fixture.host(
      encodeRateRecord({ stream: handle, maxBitrateBps: 20_000_000, maxFps: 30, maxLongSide: 960 }),
    );
    fixture.relay.handle(
      HostIntegrationsMediaRefreshSchema.parse({
        ...fence,
        type: "host.integrations.media.refresh",
        streamId,
      }),
    );
    await vi.waitFor(() => expect(fixture.method("display.refresh")).toHaveLength(1));
    expect(fixture.method("display.demand")).toHaveLength(2);
  });

  it("forwards the current generation's poster and drops an older one", async () => {
    const fixture = setup();
    const attachment = await started(fixture);
    attachment.poster(1); // Before any picture of that generation.
    attachment.frame(2, 1, true);
    attachment.poster(1);
    attachment.poster(2);
    const posters = fixture.sent.flatMap((record) =>
      record.type === MediaRecordType.POSTER ? [record] : [],
    );
    expect(posters).toHaveLength(1);
    expect(posters[0]?.header).toEqual({
      mime: MediaPosterMime.JPEG,
      stream: handle,
      epoch: 2,
      width: 320,
      height: 200,
      payloadLength: 4,
    });
    expect(Array.from(posters[0]?.payload ?? [])).toEqual([0xff, 0xd8, 0xff, 0xd9]);
  });

  it("forwards helper states: protected with its reason, nothing while warm, and the end", async () => {
    const fixture = setup();
    await started(fixture);
    fixture.state({ state: "starting", generation: 0, width: 0, height: 0 });
    fixture.state({ state: "live", generation: 4, width: 640, height: 400 });
    fixture.state({
      state: "protected",
      reason: "minimized",
      generation: 4,
      width: 640,
      height: 400,
    });
    fixture.state({ state: "warming", generation: 4, width: 640, height: 400 });
    const states = () =>
      fixture.sent.flatMap((record) =>
        record.type === MediaRecordType.STATE ? [record.body] : [],
      );
    expect(states()).toEqual([
      { state: "starting", epoch: 0 },
      { state: "live", epoch: 4 },
      { state: "protected", epoch: 4, reason: "minimized" },
    ]);

    fixture.state({
      state: "stopped",
      reason: "window-closed",
      generation: 4,
      width: 0,
      height: 0,
    });
    expect(fixture.sent.at(-1)).toEqual({
      type: MediaRecordType.CLOSE,
      stream: handle,
      body: { reason: "window-closed" },
    });
    await vi.waitFor(() => expect(stopped(fixture.events)).toHaveLength(1));
    // The Home's own stop afterwards is the same settled capture.
    stop(fixture.relay);
    // Closing waits for every stop the relay still owes the helper.
    await fixture.relay.close();
    expect(stopped(fixture.events)).toHaveLength(1);
    expect(fixture.method("display.stop")).toHaveLength(1);
  });

  it("tells viewers a failed capture failed, and settles it", async () => {
    const fixture = setup();
    await started(fixture);
    fixture.state({
      state: "failed",
      reason: "encoder-failed",
      generation: 6,
      width: 0,
      height: 0,
    });
    expect(fixture.sent.at(-1)).toEqual({
      type: MediaRecordType.STATE,
      stream: handle,
      body: { state: "failed", epoch: 6, reason: "encoder-failed" },
    });
    await vi.waitFor(() =>
      expect(stopped(fixture.events)).toEqual([
        { type: "runner.integrations.media.stopped", streamId, reason: "encoder-failed" },
      ]),
    );
  });

  it("uses the published protected epoch when the attachment closes before its first frame", async () => {
    const fixture = setup();
    const attachment = await started(fixture);
    fixture.state({ state: "protected", reason: "minimized", generation: 7, width: 0, height: 0 });
    expect(fixture.sent.at(-1)).toEqual({
      type: MediaRecordType.STATE,
      stream: handle,
      body: { state: "protected", epoch: 7, reason: "minimized" },
    });
    expect(frames(fixture.sent)).toEqual([]);
    attachment.emit("close");

    await vi.waitFor(() =>
      expect(stopped(fixture.events)).toEqual([
        { type: "runner.integrations.media.stopped", streamId, reason: "capture-failed" },
      ]),
    );
    expect(fixture.sent.at(-1)).toEqual({
      type: MediaRecordType.STATE,
      stream: handle,
      body: { state: "failed", epoch: 7, reason: "capture-failed" },
    });
  });

  it("retains the failure reason when a later stop confirms the capture settled", async () => {
    const fixture = setup();
    await started(fixture);
    fixture.answers.set("display.stop", [
      async () => {
        throw new ComputerUseBridgeError("failed", "stop failed");
      },
    ]);
    fixture.state({
      state: "failed",
      reason: "encoder-failed",
      generation: 1,
      width: 0,
      height: 0,
    });
    await vi.waitFor(() => expect(fixture.method("display.stop")).toHaveLength(1));
    expect(stopped(fixture.events)).toEqual([]);
    stop(fixture.relay);
    await vi.waitFor(() =>
      expect(stopped(fixture.events)).toEqual([
        { type: "runner.integrations.media.stopped", streamId, reason: "encoder-failed" },
      ]),
    );
  });

  it("says stopped exactly once, only after the helper confirmed the stop", async () => {
    const fixture = setup();
    const attachment = await started(fixture);
    fixture.answers.set("display.stop", [
      async () => {
        throw new ComputerUseBridgeError("outcome-unknown", "unsettled");
      },
    ]);
    stop(fixture.relay);
    stop(fixture.relay);
    expect(attachment.terminated).toBe(true);
    expect(fixture.unregistered).toEqual([handle]);
    await vi.waitFor(() => expect(fixture.method("display.stop")).toHaveLength(2), {
      timeout: 2_000,
    });
    await vi.waitFor(() => expect(stopped(fixture.events)).toHaveLength(1));
    stop(fixture.relay);
    // Closing waits for every stop the relay still owes the helper.
    await fixture.relay.close();
    expect(stopped(fixture.events)).toEqual([
      { type: "runner.integrations.media.stopped", streamId },
    ]);
    expect(fixture.method("display.stop")).toHaveLength(2);
  });

  it("never says stopped when the helper could not stop the capture", async () => {
    const fixture = setup();
    await started(fixture);
    fixture.answers.set("display.stop", [
      async () => {
        throw new ComputerUseBridgeError("failed", "helper gone");
      },
    ]);
    stop(fixture.relay);
    await vi.waitFor(() => expect(fixture.method("display.stop")).toHaveLength(1));
    // Closing waits for every stop the relay still owes the helper.
    await fixture.relay.close();
    expect(stopped(fixture.events)).toEqual([]);
  });

  it("stops publishing on uplink loss and keeps the capture until the Home stops it", async () => {
    const fixture = setup();
    const attachment = await started(fixture);
    attachment.frame(1, 1, true);
    const before = fixture.sent.length;
    fixture.lose();
    expect(fixture.unregistered).toEqual([handle]);
    fixture.uplink.connected = true; // A new connection: nothing old continues on it.
    attachment.frame(1, 2, false);
    attachment.frame(2, 3, true);
    fixture.state({ state: "live", generation: 2, width: 640, height: 400 });
    fixture.host(encodeAckRecord(handle, 1, 1));
    expect(fixture.sent).toHaveLength(before);
    expect(attachment.acks).toEqual([]);
    expect(attachment.terminated).toBe(false);
    expect(fixture.method("display.stop")).toEqual([]);

    stop(fixture.relay);
    await vi.waitFor(() => expect(stopped(fixture.events)).toHaveLength(1));
  });

  it("says stopped at once for a start with no uplink, and never starts it", async () => {
    const fixture = setup();
    fixture.uplink.connected = false;
    start(fixture.relay);
    await vi.waitFor(() => expect(stopped(fixture.events)).toHaveLength(1));
    expect(fixture.method("display.start")).toEqual([]);
    expect(fixture.sent).toEqual([]);
  });

  it("ends publication for a handle the Home closed", async () => {
    const fixture = setup();
    const attachment = await started(fixture);
    fixture.host(
      encodeControlRecord({
        type: MediaRecordType.CLOSE,
        stream: handle,
        body: { reason: "unknown-stream" },
      }),
    );
    expect(fixture.registered()).toBe(false);
    attachment.frame(1, 1, true);
    expect(frames(fixture.sent)).toEqual([]);
  });

  it("forwards an expected window to resolve and reports a non-current window", async () => {
    const fixture = setup();
    const resolve = (requestId: string, body: object) =>
      fixture.relay.handle(
        HostIntegrationsDisplayResolveSchema.parse({
          ...fence,
          type: "host.integrations.display.resolve",
          requestId,
          timeoutMs: 5_000,
          ...body,
        }),
      );
    resolve("current", { source: task, expectedWindowId: windowId });
    await vi.waitFor(() =>
      expect(fixture.events).toContainEqual({
        type: "runner.integrations.display.resolved",
        requestId: "current",
        target: { kind: "mac-window", bindingId },
        windowId,
      }),
    );
    expect(fixture.method("display.resolve")[0]?.params).toEqual({
      source: task,
      expectedWindowId: windowId,
    });

    const stale = async () => {
      throw new ComputerUseBridgeError("stale-observation", "not current");
    };
    fixture.answers.set("display.resolve", [stale, stale]);
    resolve("moved", { source: task, expectedWindowId: windowId });
    resolve("unexpected", { source: task });
    await vi.waitFor(() =>
      expect(
        fixture.events.filter((event) => event.type === "runner.integrations.display.resolved"),
      ).toHaveLength(3),
    );
    expect(fixture.events).toContainEqual({
      type: "runner.integrations.display.resolved",
      requestId: "moved",
      target: null,
      reason: "window-not-current",
    });
    expect(fixture.events).toContainEqual({
      type: "runner.integrations.display.resolved",
      requestId: "unexpected",
      target: null,
      reason: "target-unavailable",
    });
  });
});
