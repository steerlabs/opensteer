import { createConnection, type Socket } from "node:net";
import {
  MediaCodec,
  MediaFrameFlags,
  MediaPosterMime,
  MediaRecordType,
  decodeMediaRecord,
  encodeAckRecord,
  encodeControlRecord,
  encodeKeyReqRecord,
  type MediaRecord,
} from "@opensteer/media/wire";
import {
  computerUseDriverMaxMediaRecordBytes,
  computerUseDriverMediaAttachStream,
  encodeDisplayMediaFrame,
  encodeMacVideoPoster,
  macVideoPosterMaxLongSide,
  macVideoPosterMaxPayloadBytes,
  type DisplayStreamId,
} from "@opensteer/protocol";
import { LengthPrefixedFrameReader } from "@opensteer/shared/lengthPrefixedJson";
import type { ComputerUseMediaAttachment } from "../helper-client.js";

/** What one media-wire record becomes on the bridge's attachment, which the Runner reads. */
export type DriverMediaTranslation =
  | {
      readonly kind: "frame";
      /** A display envelope: what a Mac helper's attachment carries, byte for byte. */
      readonly envelope: Uint8Array;
      readonly epoch: number;
      readonly sequence: number;
    }
  | {
      readonly kind: "poster";
      readonly envelope: Uint8Array;
      /** A JPEG frame relayed as a still: credited here, since no viewer credits a still. */
      readonly credit?: { readonly epoch: number; readonly sequence: number };
    }
  | { readonly kind: "credit"; readonly epoch: number; readonly sequence: number }
  | { readonly kind: "ended"; readonly reason: string }
  | { readonly kind: "ignored" };

/**
 * Says a Windows or Linux driver's media records in the attachment shape a
 * Mac helper sends, so the bridge and the Runner's `NativeWindowVideoRelay`
 * carry them unchanged.
 *
 * - An H.264 `FRAME` is one display envelope: its epoch is the generation the
 *   driver's `display.state` events name (1 or more), its sequence and size
 *   are kept, and a key frame names the `avc1` codec its own SPS states.
 * - A JPEG `FRAME` and a JPEG `POSTER` are the generation's still.
 * - `CLOSE` on the stream ends the attachment; `CONFIG` and `STATE` are said
 *   again, as JSON events, on the driver's control endpoint.
 */
export class DriverMediaTranslator {
  readonly #streamId: DisplayStreamId;
  readonly #handle: number;

  constructor(streamId: DisplayStreamId, handle: number) {
    this.#streamId = streamId;
    this.#handle = handle;
  }

  translate(record: MediaRecord): DriverMediaTranslation {
    if ("stream" in record && record.stream !== this.#handle) return { kind: "ignored" };
    switch (record.type) {
      case MediaRecordType.FRAME: {
        const { header, payload } = record;
        if (header.stream !== this.#handle) return { kind: "ignored" };
        const generation = header.epoch;
        if (generation < 1) return { kind: "ended", reason: "A frame named generation 0." };
        if (header.codec === MediaCodec.JPEG) {
          const credit = { epoch: header.epoch, sequence: header.sequence };
          if (!this.#posterFits(header.width, header.height, payload.byteLength))
            return { kind: "credit", ...credit };
          return {
            kind: "poster",
            envelope: encodeMacVideoPoster(
              {
                streamId: this.#streamId,
                generation,
                poster: "jpeg",
                width: header.width,
                height: header.height,
              },
              payload,
            ),
            credit,
          };
        }
        const key = (header.flags & MediaFrameFlags.KEY) !== 0;
        const codec = key ? h264CodecString(payload) : undefined;
        if (key && codec === undefined)
          return { kind: "ended", reason: "A key frame carried no readable SPS." };
        return {
          kind: "frame",
          envelope: encodeDisplayMediaFrame(
            {
              streamId: this.#streamId,
              generation,
              sequence: header.sequence,
              ptsUs: header.ptsMicros,
              key,
              ...(codec === undefined ? {} : { codec }),
              width: header.width,
              height: header.height,
            },
            payload,
          ),
          epoch: header.epoch,
          sequence: header.sequence,
        };
      }
      case MediaRecordType.POSTER: {
        const { header, payload } = record;
        if (
          header.stream !== this.#handle ||
          header.mime !== MediaPosterMime.JPEG ||
          !this.#posterFits(header.width, header.height, payload.byteLength)
        )
          return { kind: "ignored" };
        if (header.epoch < 1) return { kind: "ignored" };
        return {
          kind: "poster",
          envelope: encodeMacVideoPoster(
            {
              streamId: this.#streamId,
              generation: header.epoch,
              poster: "jpeg",
              width: header.width,
              height: header.height,
            },
            payload,
          ),
        };
      }
      case MediaRecordType.CLOSE:
        return { kind: "ended", reason: record.body.reason ?? "The driver ended the stream." };
      default:
        return { kind: "ignored" };
    }
  }

  #posterFits(width: number, height: number, bytes: number): boolean {
    return (
      width <= macVideoPosterMaxLongSide &&
      height <= macVideoPosterMaxLongSide &&
      bytes >= 1 &&
      bytes <= macVideoPosterMaxPayloadBytes
    );
  }
}

/**
 * The `avc1.PPCCLL` codec of an Annex B access unit, from its first SPS:
 * profile, constraint flags and level, as WebCodecs names them. Undefined when
 * the access unit has no SPS before its first coded slice.
 */
export function h264CodecString(annexB: Uint8Array): string | undefined {
  const length = annexB.byteLength;
  let index = 0;
  while (index + 3 < length) {
    if (annexB[index] !== 0 || annexB[index + 1] !== 0) {
      index += 1;
      continue;
    }
    const startCode =
      annexB[index + 2] === 1 ? 3 : annexB[index + 2] === 0 && annexB[index + 3] === 1 ? 4 : 0;
    if (startCode === 0) {
      index += 1;
      continue;
    }
    const nal = index + startCode;
    if (nal >= length) return undefined;
    const type = annexB[nal]! & 0x1f;
    if (type === 7) {
      if (nal + 3 >= length) return undefined;
      const hex = (value: number) => value.toString(16).padStart(2, "0");
      return `avc1.${hex(annexB[nal + 1]!)}${hex(annexB[nal + 2]!)}${hex(annexB[nal + 3]!)}`;
    }
    // A coded slice comes after its parameter sets; there is no SPS for this frame.
    if (type >= 1 && type <= 5) return undefined;
    index = nal + 1;
  }
  return undefined;
}

/** One media-wire record as the media pipe carries it: its 4-byte big-endian length first. */
export function lengthPrefixedMediaRecord(record: Uint8Array): Buffer {
  const frame = Buffer.allocUnsafe(4 + record.byteLength);
  frame.writeUInt32BE(record.byteLength, 0);
  frame.set(record, 4);
  return frame;
}

export interface DriverMediaAttachOptions {
  /** The driver's media pipe or socket (`strategy.mediaEndpoint`). */
  readonly endpoint: string;
  /** The one-use token `display.start` answered. */
  readonly token: string;
  /** The stream `display.start` named, which every record relayed says it belongs to. */
  readonly streamId: DisplayStreamId;
  readonly deadline: number;
  readonly now?: () => number;
  /** Opens the endpoint; replaced in tests. */
  readonly connect?: (endpoint: string) => Socket;
  /** One display envelope for the bridge, which relays it to the Runner unchanged. */
  readonly onRecord: (envelope: Buffer) => void;
  /** The stream ended after it attached. */
  readonly onLost: (reason: string) => void;
}

/** A driver's media attachment, with the key-frame request only a v12 pipe has. */
export interface DriverMediaAttachment extends ComputerUseMediaAttachment {
  requestKeyFrame(): void;
}

/**
 * Attaches one window video stream on a Windows or Linux driver's media pipe
 * and relays it in the Mac attachment's shape (see {@link DriverMediaTranslator}).
 *
 * Credit is end to end: the Runner acknowledges each frame it took, the bridge
 * calls `ack`, and only then does the driver hear `ACK` for that frame — so a
 * slow viewer slows the encoder rather than filling a buffer on the way.
 */
export async function attachDriverMedia(
  options: DriverMediaAttachOptions,
): Promise<DriverMediaAttachment> {
  const now = options.now ?? Date.now;
  const remaining = options.deadline - now();
  if (remaining <= 0) throw new Error("Video attachment ran out of time.");
  const connect = options.connect ?? ((endpoint: string) => createConnection(endpoint));
  const socket = connect(options.endpoint);
  const reader = new LengthPrefixedFrameReader(computerUseDriverMaxMediaRecordBytes);
  /** Frames relayed and not yet credited back, by sequence. */
  const owed = new Map<number, number>();
  let translator: DriverMediaTranslator | undefined;
  let handle = 0;
  let lastEpoch = 0;
  let attached = false;
  let closed = false;

  const write = (record: Uint8Array) => {
    if (!socket.destroyed && socket.writable) socket.write(lengthPrefixedMediaRecord(record));
  };
  const credit = (epoch: number, sequence: number) => {
    write(encodeAckRecord(handle, epoch, sequence));
  };
  const attachment: DriverMediaAttachment = {
    ack(sequence) {
      if (!attached || closed || !Number.isSafeInteger(sequence) || sequence < 0) return;
      const epoch = owed.get(sequence);
      if (epoch === undefined) return;
      owed.delete(sequence);
      credit(epoch, sequence);
    },
    requestKeyFrame() {
      if (attached && !closed) write(encodeKeyReqRecord(handle, lastEpoch));
    },
    close() {
      if (closed) return;
      closed = true;
      socket.destroy();
    },
  };

  return await new Promise<DriverMediaAttachment>((resolve, reject) => {
    const timer = setTimeout(
      () => {
        attachment.close();
        reject(new Error("Video attachment timed out."));
      },
      Math.max(1, remaining),
    );
    const end = (reason: string) => {
      clearTimeout(timer);
      const wasAttached = attached;
      const wasClosed = closed;
      attachment.close();
      if (!wasAttached) reject(new Error(reason));
      else if (!wasClosed) options.onLost(reason);
    };
    socket.once("connect", () => {
      write(
        encodeControlRecord({
          type: MediaRecordType.OPEN,
          stream: computerUseDriverMediaAttachStream,
          body: { requestId: options.token },
        }),
      );
    });
    socket.once("close", () => end("Video attachment ended."));
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk: Buffer) => {
      let records: Buffer[];
      try {
        records = reader.push(chunk);
      } catch {
        end("The driver sent an oversized media record.");
        return;
      }
      for (const bytes of records) {
        if (closed) return;
        let record: MediaRecord;
        try {
          record = decodeMediaRecord(bytes);
        } catch {
          end("The driver sent an unreadable media record.");
          return;
        }
        if (!attached) {
          if (record.type === MediaRecordType.CLOSE && record.body.requestId === options.token) {
            end(record.body.reason ?? "The driver refused this video attachment.");
            return;
          }
          if (
            record.type !== MediaRecordType.OPEN ||
            record.body.requestId !== options.token ||
            record.stream === computerUseDriverMediaAttachStream
          ) {
            end("The driver answered this video attachment out of order.");
            return;
          }
          handle = record.stream;
          translator = new DriverMediaTranslator(options.streamId, handle);
          attached = true;
          clearTimeout(timer);
          resolve(attachment);
          continue;
        }
        const translated = translator!.translate(record);
        switch (translated.kind) {
          case "frame":
            lastEpoch = translated.epoch;
            owed.set(translated.sequence, translated.epoch);
            options.onRecord(Buffer.from(translated.envelope));
            break;
          case "poster":
            if (translated.credit) credit(translated.credit.epoch, translated.credit.sequence);
            options.onRecord(Buffer.from(translated.envelope));
            break;
          case "credit":
            credit(translated.epoch, translated.sequence);
            break;
          case "ended":
            end(translated.reason);
            return;
          case "ignored":
            break;
        }
      }
    });
  });
}
