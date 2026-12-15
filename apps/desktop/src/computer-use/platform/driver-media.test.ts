import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MediaCodec,
  MediaFrameFlags,
  MediaPosterMime,
  MediaRecordType,
  decodeMediaRecord,
  encodeControlRecord,
  encodeFrameRecord,
  encodePosterRecord,
  type MediaRecord,
} from "@opensteer/media/wire";
import {
  computerUseDriverMaxMediaRecordBytes,
  decodeMacVideoAttachmentRecord,
  type DisplayStreamId,
} from "@opensteer/protocol";
import { LengthPrefixedFrameReader } from "@opensteer/shared/lengthPrefixedJson";
import {
  DriverMediaTranslator,
  attachDriverMedia,
  h264CodecString,
  lengthPrefixedMediaRecord,
} from "./driver-media.js";

const streamId = "dsp_00000000-0000-4000-8000-000000000004" as DisplayStreamId;
const token = "00000000-0000-4000-8000-000000000007";
const handle = 7;

const sps = [0x67, 0x64, 0x00, 0x1f, 0xac, 0xd9, 0x40];
const pps = [0x68, 0xeb, 0xe3, 0xcb];
/** An access unit as a hardware encoder writes a key frame: AUD, SPS, PPS, IDR slice. */
const keyFrame = Uint8Array.from([
  // Access unit delimiter.
  0,
  0,
  0,
  1,
  0x09,
  0xf0,
  // Sequence parameter set.
  0,
  0,
  0,
  1,
  ...sps,
  // Picture parameter set.
  0,
  0,
  1,
  ...pps,
  // IDR slice.
  0,
  0,
  1,
  0x65,
  0x88,
  0x84,
  0x00,
]);
const deltaFrame = Uint8Array.from([0, 0, 0, 1, 0x41, 0x9a, 0x02, 0x10]);
const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0xff, 0xd9]);

function h264(
  sequence: number,
  payload: Uint8Array,
  options: { readonly epoch?: number; readonly key?: boolean; readonly stream?: number } = {},
): Uint8Array {
  const key = options.key ?? payload === keyFrame;
  return encodeFrameRecord(
    {
      flags: key ? MediaFrameFlags.KEY : MediaFrameFlags.NONE,
      codec: MediaCodec.H264_ANNEX_B,
      stream: options.stream ?? handle,
      epoch: options.epoch ?? 2,
      sequence,
      keySequence: key ? sequence : 0,
      ptsMicros: 1_000 + sequence * 33_333,
      width: 1280,
      height: 720,
    },
    payload,
  );
}

function jpegFrame(sequence: number, width: number, height: number): Uint8Array {
  return encodeFrameRecord(
    {
      flags: MediaFrameFlags.NONE,
      codec: MediaCodec.JPEG,
      stream: handle,
      epoch: 1,
      sequence,
      keySequence: sequence,
      ptsMicros: 5_000,
      width,
      height,
    },
    jpeg,
  );
}

describe("the avc1 codec a key frame states", () => {
  it("reads profile, constraints and level from the first SPS, past an access unit delimiter", () => {
    expect(h264CodecString(keyFrame)).toBe("avc1.64001f");
    expect(h264CodecString(Uint8Array.from([0, 0, 1, 0x67, 0x42, 0xc0, 0x28]))).toBe("avc1.42c028");
  });

  it("has none for a frame whose slice comes before any SPS, or a cut-off SPS", () => {
    expect(h264CodecString(deltaFrame)).toBeUndefined();
    expect(h264CodecString(Uint8Array.from([0, 0, 1, 0x65, 0x88, 0, 0, 1, ...sps]))).toBe(
      undefined,
    );
    expect(h264CodecString(Uint8Array.from([0, 0, 1, 0x67, 0x64]))).toBeUndefined();
    expect(h264CodecString(new Uint8Array())).toBeUndefined();
  });
});

describe("a driver's media records, said as a Mac helper's attachment", () => {
  const translator = new DriverMediaTranslator(streamId, handle);
  const translate = (bytes: Uint8Array) => translator.translate(decodeMediaRecord(bytes));

  it("makes an H.264 frame one display envelope whose generation is the record's epoch", () => {
    const key = translate(h264(0, keyFrame));
    expect(key).toMatchObject({ kind: "frame", epoch: 2, sequence: 0 });
    if (key.kind !== "frame") throw new Error("not a frame");
    const decoded = decodeMacVideoAttachmentRecord(key.envelope);
    expect(decoded).toMatchObject({
      kind: "frame",
      header: {
        streamId,
        generation: 2,
        sequence: 0,
        ptsUs: 1_000,
        key: true,
        codec: "avc1.64001f",
        width: 1280,
        height: 720,
      },
    });
    expect(Buffer.from(decoded.payload)).toEqual(Buffer.from(keyFrame));

    const delta = translate(h264(1, deltaFrame));
    if (delta.kind !== "frame") throw new Error("not a frame");
    const header = decodeMacVideoAttachmentRecord(delta.envelope).header;
    expect(header).toMatchObject({ key: false, sequence: 1, generation: 2 });
    expect(header).not.toHaveProperty("codec");
  });

  it("makes a small JPEG frame the generation's still, credited at once, and a big one only credit", () => {
    const still = translate(jpegFrame(3, 320, 200));
    expect(still).toMatchObject({ kind: "poster", credit: { epoch: 1, sequence: 3 } });
    if (still.kind !== "poster") throw new Error("not a poster");
    expect(decodeMacVideoAttachmentRecord(still.envelope)).toMatchObject({
      kind: "poster",
      header: { streamId, generation: 1, poster: "jpeg", width: 320, height: 200 },
    });
    expect(translate(jpegFrame(4, 1280, 720))).toEqual({ kind: "credit", epoch: 1, sequence: 4 });
  });

  it("relays a JPEG poster, and ignores one for another stream, of another type, or generation 0", () => {
    const poster = (stream: number, epoch: number, mime: 1 | 2 = MediaPosterMime.JPEG) =>
      encodePosterRecord({ mime, stream, epoch, width: 320, height: 200 }, jpeg);
    const relayed = translate(poster(handle, 3));
    if (relayed.kind !== "poster") throw new Error("not a poster");
    expect(relayed.credit).toBeUndefined();
    expect(decodeMacVideoAttachmentRecord(relayed.envelope).header).toMatchObject({
      generation: 3,
      poster: "jpeg",
    });
    expect(translate(poster(handle + 1, 3))).toEqual({ kind: "ignored" });
    expect(translate(poster(handle, 3, MediaPosterMime.WEBP))).toEqual({ kind: "ignored" });
    expect(translate(poster(handle, 0))).toEqual({ kind: "ignored" });
  });

  it("ends the stream on CLOSE, generation 0, or a key frame with no SPS; ignores other streams", () => {
    expect(
      translate(
        encodeControlRecord({
          type: MediaRecordType.CLOSE,
          stream: handle,
          body: { reason: "The window closed." },
        }),
      ),
    ).toEqual({ kind: "ended", reason: "The window closed." });
    expect(translate(h264(0, keyFrame, { epoch: 0 }))).toMatchObject({ kind: "ended" });
    expect(translate(h264(0, deltaFrame, { key: true }))).toMatchObject({ kind: "ended" });
    expect(translate(h264(0, keyFrame, { stream: handle + 1 }))).toEqual({ kind: "ignored" });
    expect(
      translate(
        encodeControlRecord({
          type: MediaRecordType.STATE,
          stream: handle,
          body: { state: "live", epoch: 2 },
        }),
      ),
    ).toEqual({ kind: "ignored" });
  });
});

interface FakeMediaPipe {
  readonly endpoint: string;
  readonly received: MediaRecord[];
  /** What the driver does with each record the desktop sends. */
  answer: (record: MediaRecord, send: (record: Uint8Array) => void) => void;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fakeMediaPipe(): Promise<FakeMediaPipe> {
  const root =
    process.platform === "win32"
      ? null
      : await mkdtemp(path.join(process.platform === "darwin" ? "/tmp" : tmpdir(), "osdm-"));
  const endpoint =
    root === null
      ? `\\\\.\\pipe\\opensteer-media-test-${randomUUID()}`
      : path.join(root, "media.sock");
  const fake: FakeMediaPipe = { endpoint, received: [], answer: () => undefined };
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    const reader = new LengthPrefixedFrameReader(computerUseDriverMaxMediaRecordBytes);
    const send = (record: Uint8Array) => socket.write(lengthPrefixedMediaRecord(record));
    socket.on("error", () => undefined);
    socket.on("data", (chunk: Buffer) => {
      for (const bytes of reader.push(chunk)) {
        const record = decodeMediaRecord(bytes);
        fake.received.push(record);
        fake.answer(record, send);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(endpoint, resolve));
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (root !== null) await rm(root, { recursive: true, force: true });
  });
  return fake;
}

function opensOn(stream: number, then: (send: (record: Uint8Array) => void) => void = () => {}) {
  return (record: MediaRecord, send: (record: Uint8Array) => void) => {
    if (record.type !== MediaRecordType.OPEN || record.stream !== 0) return;
    send(
      encodeControlRecord({
        type: MediaRecordType.OPEN,
        stream,
        body: { requestId: record.body.requestId! },
      }),
    );
    then(send);
  };
}

describe("attaching a Windows or Linux driver's window video", () => {
  it("attaches by its token, relays each frame as an envelope, and credits only what was taken", async () => {
    const pipe = await fakeMediaPipe();
    pipe.answer = opensOn(handle, (send) => {
      send(h264(0, keyFrame));
      send(h264(1, deltaFrame));
    });
    const relayed: Buffer[] = [];
    const onLost = vi.fn();
    const attachment = await attachDriverMedia({
      endpoint: pipe.endpoint,
      token,
      streamId,
      deadline: Date.now() + 5_000,
      onRecord: (envelope) => relayed.push(envelope),
      onLost,
    });
    expect(pipe.received[0]).toEqual({
      type: MediaRecordType.OPEN,
      stream: 0,
      body: { requestId: token },
    });
    await vi.waitFor(() => expect(relayed).toHaveLength(2));
    expect(relayed.map((envelope) => decodeMacVideoAttachmentRecord(envelope).header)).toEqual([
      expect.objectContaining({ streamId, generation: 2, sequence: 0, codec: "avc1.64001f" }),
      expect.objectContaining({ streamId, generation: 2, sequence: 1, key: false }),
    ]);

    // Credit is the viewer's: each frame it took, once, and never one it was not sent.
    attachment.ack(1);
    attachment.ack(1);
    attachment.ack(99);
    attachment.ack(0);
    attachment.requestKeyFrame();
    await vi.waitFor(() => expect(pipe.received).toHaveLength(4));
    expect(pipe.received.slice(1)).toEqual([
      { type: MediaRecordType.ACK, stream: handle, epoch: 2, sequence: 1 },
      { type: MediaRecordType.ACK, stream: handle, epoch: 2, sequence: 0 },
      { type: MediaRecordType.KEYREQ, stream: handle, epoch: 2 },
    ]);
    expect(onLost).not.toHaveBeenCalled();
    attachment.close();
  });

  it("relays a JPEG frame as a still and credits it itself", async () => {
    const pipe = await fakeMediaPipe();
    pipe.answer = opensOn(handle, (send) => send(jpegFrame(3, 320, 200)));
    const relayed: Buffer[] = [];
    const attachment = await attachDriverMedia({
      endpoint: pipe.endpoint,
      token,
      streamId,
      deadline: Date.now() + 5_000,
      onRecord: (envelope) => relayed.push(envelope),
      onLost: () => undefined,
    });
    await vi.waitFor(() => expect(relayed).toHaveLength(1));
    expect(decodeMacVideoAttachmentRecord(relayed[0]!).kind).toBe("poster");
    await vi.waitFor(() =>
      expect(pipe.received).toContainEqual({
        type: MediaRecordType.ACK,
        stream: handle,
        epoch: 1,
        sequence: 3,
      }),
    );
    attachment.close();
  });

  it("is lost once when the driver ends the stream, and never when the desktop closes it", async () => {
    const pipe = await fakeMediaPipe();
    let sendLater: ((record: Uint8Array) => void) | undefined;
    pipe.answer = opensOn(handle, (send) => (sendLater = send));
    const onLost = vi.fn();
    await attachDriverMedia({
      endpoint: pipe.endpoint,
      token,
      streamId,
      deadline: Date.now() + 5_000,
      onRecord: () => undefined,
      onLost,
    });
    sendLater!(
      encodeControlRecord({
        type: MediaRecordType.CLOSE,
        stream: handle,
        body: { reason: "The window closed." },
      }),
    );
    await vi.waitFor(() => expect(onLost).toHaveBeenCalledWith("The window closed."));

    const quiet = vi.fn();
    let socket: Socket | undefined;
    const second = await attachDriverMedia({
      endpoint: pipe.endpoint,
      token,
      streamId,
      deadline: Date.now() + 5_000,
      connect: (endpoint) => (socket = createConnection(endpoint)),
      onRecord: () => undefined,
      onLost: quiet,
    });
    const closed = once(socket!, "close");
    second.close();
    await closed;
    expect(onLost).toHaveBeenCalledTimes(1);
    expect(quiet).not.toHaveBeenCalled();
  });

  it("fails to attach when the driver refuses the token, answers out of order, or never answers", async () => {
    const pipe = await fakeMediaPipe();
    const attach = (deadline = Date.now() + 5_000) =>
      attachDriverMedia({
        endpoint: pipe.endpoint,
        token,
        streamId,
        deadline,
        onRecord: () => undefined,
        onLost: () => {
          throw new Error("an attachment that never attached was lost");
        },
      });

    pipe.answer = (_record, send) =>
      send(
        encodeControlRecord({
          type: MediaRecordType.CLOSE,
          stream: 0,
          body: { requestId: token, reason: "That window video ended." },
        }),
      );
    await expect(attach()).rejects.toThrow("That window video ended.");

    pipe.answer = (_record, send) =>
      send(
        encodeControlRecord({
          type: MediaRecordType.OPEN,
          stream: handle,
          body: { requestId: "another-token" },
        }),
      );
    await expect(attach()).rejects.toThrow("out of order");

    pipe.answer = () => undefined;
    await expect(attach(Date.now() + 50)).rejects.toThrow("timed out");
    await expect(attach(Date.now() - 1)).rejects.toThrow("ran out of time");
  });
});
