/**
 * Fixed-header binary media wire format (v1).
 *
 * Zero external dependencies — runs identically in Node, Electron Main/Renderer,
 * Web Workers, browsers, and React Native. Every record starts with
 * `[version: u8, type: u8]` and uses little-endian integers.
 *
 * FRAME records carry a fixed 40-byte header followed directly by raw Annex B
 * H.264 or JPEG bytes so the Host stores and fans out the exact received buffer
 * with zero per-viewer copying, JSON parsing, or schema overhead.
 */

export const MEDIA_WIRE_VERSION = 1 as const;

export const MEDIA_FRAME_HEADER_BYTES = 40 as const;
export const MEDIA_ACK_BYTES = 16 as const;
export const MEDIA_KEYREQ_BYTES = 12 as const;
export const MEDIA_RATE_BYTES = 16 as const;
export const MEDIA_POSTER_HEADER_BYTES = 20 as const;
export const MEDIA_CONTROL_HEADER_BYTES = 12 as const;

export const MEDIA_MAX_FRAME_PAYLOAD_BYTES = 4 * 1_024 * 1_024;
export const MEDIA_MAX_POSTER_PAYLOAD_BYTES = 512 * 1_024;
export const MEDIA_MAX_CONTROL_BODY_BYTES = 16 * 1_024;
export const MEDIA_MAX_DIMENSION = 16_384;
export const MEDIA_MAX_MESSAGE_BYTES = MEDIA_FRAME_HEADER_BYTES + MEDIA_MAX_FRAME_PAYLOAD_BYTES;

export const MediaRecordType = {
  FRAME: 1,
  ACK: 2,
  KEYREQ: 3,
  RATE: 4,
  POSTER: 5,
  OPEN: 10,
  CONFIG: 11,
  STATE: 12,
  SUBSCRIBE: 13,
  UNSUBSCRIBE: 14,
  CLOSE: 16,
} as const;
export type MediaRecordTypeValue = (typeof MediaRecordType)[keyof typeof MediaRecordType];

export const MediaFrameFlags = {
  NONE: 0,
  KEY: 1 << 0,
  DISCARDABLE: 1 << 1,
  REFINE: 1 << 2,
} as const;

export const MediaCodec = {
  H264_ANNEX_B: 1,
  JPEG: 2,
} as const;
export type MediaCodecValue = (typeof MediaCodec)[keyof typeof MediaCodec];

export const MediaPosterMime = {
  JPEG: 1,
  WEBP: 2,
} as const;
export type MediaPosterMimeValue = (typeof MediaPosterMime)[keyof typeof MediaPosterMime];

export class MediaWireError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MediaWireError";
  }
}

export class MediaWireVersionError extends MediaWireError {
  readonly receivedVersion: number;
  constructor(receivedVersion: number) {
    super(`Unsupported media wire version ${receivedVersion} (expected ${MEDIA_WIRE_VERSION}).`);
    this.name = "MediaWireVersionError";
    this.receivedVersion = receivedVersion;
  }
}

export interface MediaFrameHeader {
  readonly flags: number;
  readonly codec: MediaCodecValue;
  readonly stream: number;
  readonly epoch: number;
  readonly sequence: number;
  readonly keySequence: number;
  readonly payloadLength: number;
  readonly ptsMicros: number;
  readonly width: number;
  readonly height: number;
}

export interface MediaFrameRecord {
  readonly type: typeof MediaRecordType.FRAME;
  readonly header: MediaFrameHeader;
  /** Zero-copy subarray view into the underlying message buffer. */
  readonly payload: Uint8Array;
}

export interface MediaAckRecord {
  readonly type: typeof MediaRecordType.ACK;
  readonly stream: number;
  readonly epoch: number;
  readonly sequence: number;
}

export interface MediaKeyReqRecord {
  readonly type: typeof MediaRecordType.KEYREQ;
  readonly stream: number;
  readonly epoch: number;
}

export interface MediaRateRecord {
  readonly type: typeof MediaRecordType.RATE;
  readonly stream: number;
  readonly maxBitrateBps: number;
  readonly maxFps: number;
  readonly maxLongSide: number;
}

export interface MediaPosterHeader {
  readonly mime: MediaPosterMimeValue;
  readonly stream: number;
  readonly epoch: number;
  readonly width: number;
  readonly height: number;
  readonly payloadLength: number;
}

export interface MediaPosterRecord {
  readonly type: typeof MediaRecordType.POSTER;
  readonly header: MediaPosterHeader;
  /** Zero-copy subarray view into the underlying message buffer. */
  readonly payload: Uint8Array;
}

export interface MediaCropRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Viewer correlation. One viewer link may hold several `requestId`s (aliases) on one stream
 * handle: viewers that reach the same exact capture target by different SUBSCRIBEs share it.
 * The Home answers each SUBSCRIBE with its own OPEN `{ requestId }` on that handle (the record's
 * `stream`), sends each payload once per link, and ends one alias with CLOSE `{ requestId }`. A
 * viewer ends one alias with UNSUBSCRIBE `{ requestId }` (with its `stream`, if given, matching),
 * or every alias of a handle with UNSUBSCRIBE `{ stream }` alone. The link's pacer for a handle
 * goes only when its last alias leaves.
 */
export interface MediaOpenBody {
  readonly sessionId?: string;
  readonly surfaceId?: string;
  readonly codec?: MediaCodecValue;
  readonly requestId?: string;
}

export interface MediaConfigBody {
  readonly epoch: number;
  readonly codec: MediaCodecValue;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly captureWidth: number;
  readonly captureHeight: number;
  readonly deviceScaleFactor: number;
  readonly geometryRevision: number;
  readonly captureRevision?: number;
  readonly crop?: MediaCropRect;
  /** A composed Mac window picture (native producers); absent for browser and phone pictures. */
  readonly displayWindow?: true;
}

/** `protected` always carries its reason: the producer withholds pictures it could take. */
export type MediaStreamLifecycleState = "starting" | "live" | "asleep" | "protected" | "failed";

export interface MediaStateBody {
  readonly state: MediaStreamLifecycleState;
  readonly epoch: number;
  readonly reason?: string;
}

/** How a viewer names a display picture; branded IDs are checked at the Home boundary. */
export type MediaDisplaySource =
  | { readonly kind: "task-session"; readonly sessionId: string; readonly appKey?: string }
  | { readonly kind: "owner-view"; readonly viewId: string; readonly generation: number }
  | { readonly kind: "tab"; readonly tabId: string };

export type MediaSubscribeTarget =
  | { readonly kind: "browser"; readonly sessionId: string; readonly surfaceId: string }
  | { readonly kind: "display"; readonly source: MediaDisplaySource };

export interface MediaSubscribeBody {
  readonly requestId: string;
  readonly target: MediaSubscribeTarget;
  readonly mode: "control" | "watch";
  /** The largest picture this device decodes; the stream never exceeds its viewers' smallest. */
  readonly maxLongSide: number;
  /** The long side the view shows now; later changes travel as viewer `RATE.maxLongSide`. */
  readonly viewLongSide: number;
}

export interface MediaUnsubscribeBody {
  readonly stream?: number;
  readonly requestId?: string;
}

export interface MediaCloseBody {
  readonly reason?: string;
  readonly code?: number;
  readonly requestId?: string;
  readonly tryAgain?: boolean;
}

export type MediaControlRecord =
  | {
      readonly type: typeof MediaRecordType.OPEN;
      readonly stream: number;
      readonly body: MediaOpenBody;
    }
  | {
      readonly type: typeof MediaRecordType.CONFIG;
      readonly stream: number;
      readonly body: MediaConfigBody;
    }
  | {
      readonly type: typeof MediaRecordType.STATE;
      readonly stream: number;
      readonly body: MediaStateBody;
    }
  | {
      readonly type: typeof MediaRecordType.SUBSCRIBE;
      readonly stream: number;
      readonly body: MediaSubscribeBody;
    }
  | {
      readonly type: typeof MediaRecordType.UNSUBSCRIBE;
      readonly stream: number;
      readonly body: MediaUnsubscribeBody;
    }
  | {
      readonly type: typeof MediaRecordType.CLOSE;
      readonly stream: number;
      readonly body: MediaCloseBody;
    };

export type MediaRecord =
  | MediaFrameRecord
  | MediaAckRecord
  | MediaKeyReqRecord
  | MediaRateRecord
  | MediaPosterRecord
  | MediaControlRecord;

export interface MediaRecordPeek {
  readonly version: number;
  readonly type: MediaRecordTypeValue;
  readonly stream: number;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function assertU32(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new MediaWireError(`Invalid u32 ${name}: ${value}`);
  }
  return value;
}

function assertU16(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new MediaWireError(`Invalid u16 ${name}: ${value}`);
  }
  return value;
}

function assertU8(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 0xff) {
    throw new MediaWireError(`Invalid u8 ${name}: ${value}`);
  }
  return value;
}

function assertDimension(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1 || value > MEDIA_MAX_DIMENSION) {
    throw new MediaWireError(`Invalid dimension ${name}: ${value}`);
  }
  return value;
}

function assertPtsMicros(value: number): bigint {
  if (!Number.isInteger(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) {
    throw new MediaWireError(`Invalid ptsMicros: ${value}`);
  }
  return BigInt(value);
}

function assertCodec(value: number): MediaCodecValue {
  if (value !== MediaCodec.H264_ANNEX_B && value !== MediaCodec.JPEG) {
    throw new MediaWireError(`Invalid media codec: ${value}`);
  }
  return value;
}

function assertPosterMime(value: number): MediaPosterMimeValue {
  if (value !== MediaPosterMime.JPEG && value !== MediaPosterMime.WEBP) {
    throw new MediaWireError(`Invalid poster mime: ${value}`);
  }
  return value;
}

function assertVersion(bytes: Uint8Array): void {
  if (bytes.byteLength < 8) {
    throw new MediaWireError(`Media record too short (${bytes.byteLength} bytes).`);
  }
  const version = bytes[0]!;
  if (version !== MEDIA_WIRE_VERSION) {
    throw new MediaWireVersionError(version);
  }
}

/** O(1) header peek: validates version and returns record type + stream handle without touching payload or JSON. */
export function peekMediaRecord(bytes: Uint8Array): MediaRecordPeek {
  assertVersion(bytes);
  const type = bytes[1]!;
  if (!isKnownRecordType(type)) {
    throw new MediaWireError(`Unknown media record type: ${type}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    version: MEDIA_WIRE_VERSION,
    type,
    stream: view.getUint32(4, true),
  };
}

function isKnownRecordType(value: number): value is MediaRecordTypeValue {
  return (
    value === MediaRecordType.FRAME ||
    value === MediaRecordType.ACK ||
    value === MediaRecordType.KEYREQ ||
    value === MediaRecordType.RATE ||
    value === MediaRecordType.POSTER ||
    value === MediaRecordType.OPEN ||
    value === MediaRecordType.CONFIG ||
    value === MediaRecordType.STATE ||
    value === MediaRecordType.SUBSCRIBE ||
    value === MediaRecordType.UNSUBSCRIBE ||
    value === MediaRecordType.CLOSE
  );
}

/**
 * Writes the 40-byte FRAME header directly into the start of `target` (which
 * must be `40 + header.payloadLength` bytes). Lets producers do a single
 * allocation + single `chunk.copyTo(target.subarray(40))`.
 */
export function writeFrameHeaderInto(target: Uint8Array, header: MediaFrameHeader): void {
  const payloadLength = assertU32(header.payloadLength, "payloadLength");
  if (payloadLength < 1 || payloadLength > MEDIA_MAX_FRAME_PAYLOAD_BYTES) {
    throw new MediaWireError(`Frame payload length out of range: ${payloadLength}`);
  }
  if (target.byteLength < MEDIA_FRAME_HEADER_BYTES + payloadLength) {
    throw new MediaWireError(
      `Target buffer too small (${target.byteLength} < ${MEDIA_FRAME_HEADER_BYTES + payloadLength}).`,
    );
  }
  const flags = assertU8(header.flags, "flags");
  if ((flags & ~0x07) !== 0) {
    throw new MediaWireError(`Unknown frame flag bits: ${flags}`);
  }
  const codec = assertCodec(header.codec);
  const stream = assertU32(header.stream, "stream");
  if (stream === 0) throw new MediaWireError("Frame stream handle must be > 0.");
  const epoch = assertU32(header.epoch, "epoch");
  const sequence = assertU32(header.sequence, "sequence");
  const keySequence = assertU32(header.keySequence, "keySequence");
  if (keySequence > sequence) {
    throw new MediaWireError(`keySequence (${keySequence}) cannot exceed sequence (${sequence}).`);
  }
  const pts = assertPtsMicros(header.ptsMicros);
  const width = assertDimension(header.width, "width");
  const height = assertDimension(header.height, "height");

  const view = new DataView(target.buffer, target.byteOffset, MEDIA_FRAME_HEADER_BYTES);
  view.setUint8(0, MEDIA_WIRE_VERSION);
  view.setUint8(1, MediaRecordType.FRAME);
  view.setUint8(2, flags);
  view.setUint8(3, codec);
  view.setUint32(4, stream, true);
  view.setUint32(8, epoch, true);
  view.setUint32(12, sequence, true);
  view.setUint32(16, keySequence, true);
  view.setUint32(20, payloadLength, true);
  view.setBigUint64(24, pts, true);
  view.setUint16(32, width, true);
  view.setUint16(34, height, true);
  view.setUint32(36, 0, true);
}

export function encodeFrameRecord(
  header: Omit<MediaFrameHeader, "payloadLength">,
  payload: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(MEDIA_FRAME_HEADER_BYTES + payload.byteLength);
  writeFrameHeaderInto(out, { ...header, payloadLength: payload.byteLength });
  out.set(payload, MEDIA_FRAME_HEADER_BYTES);
  return out;
}

/** Zero-copy hot-path FRAME header reader. Validates exact length and invariants. */
export function readFrameHeader(bytes: Uint8Array): MediaFrameHeader {
  assertVersion(bytes);
  if (bytes[1] !== MediaRecordType.FRAME) {
    throw new MediaWireError(`Expected FRAME record, got type ${bytes[1]}.`);
  }
  if (bytes.byteLength < MEDIA_FRAME_HEADER_BYTES + 1) {
    throw new MediaWireError(`FRAME record too short (${bytes.byteLength} bytes).`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, MEDIA_FRAME_HEADER_BYTES);
  const flags = view.getUint8(2);
  if ((flags & ~0x07) !== 0) {
    throw new MediaWireError(`Unknown frame flag bits: ${flags}`);
  }
  const codec = assertCodec(view.getUint8(3));
  const stream = view.getUint32(4, true);
  if (stream === 0) throw new MediaWireError("Frame stream handle must be > 0.");
  const epoch = view.getUint32(8, true);
  const sequence = view.getUint32(12, true);
  const keySequence = view.getUint32(16, true);
  const payloadLength = view.getUint32(20, true);
  if (
    payloadLength < 1 ||
    payloadLength > MEDIA_MAX_FRAME_PAYLOAD_BYTES ||
    bytes.byteLength !== MEDIA_FRAME_HEADER_BYTES + payloadLength
  ) {
    throw new MediaWireError(
      `Invalid FRAME payload length ${payloadLength} for message of ${bytes.byteLength} bytes.`,
    );
  }
  if (keySequence > sequence) {
    throw new MediaWireError(`keySequence (${keySequence}) cannot exceed sequence (${sequence}).`);
  }
  const ptsBig = view.getBigUint64(24, true);
  if (ptsBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new MediaWireError(`ptsMicros exceeds JS safe integer range.`);
  }
  const width = assertDimension(view.getUint16(32, true), "width");
  const height = assertDimension(view.getUint16(34, true), "height");
  const reserved = view.getUint32(36, true);
  if (reserved !== 0) {
    throw new MediaWireError(`Non-zero reserved field in FRAME header: ${reserved}`);
  }
  return {
    flags,
    codec,
    stream,
    epoch,
    sequence,
    keySequence,
    payloadLength,
    ptsMicros: Number(ptsBig),
    width,
    height,
  };
}

export function isKeyFrame(header: Pick<MediaFrameHeader, "flags" | "codec">): boolean {
  return header.codec === MediaCodec.JPEG || (header.flags & MediaFrameFlags.KEY) !== 0;
}

export function encodeAckRecord(stream: number, epoch: number, sequence: number): Uint8Array {
  const s = assertU32(stream, "stream");
  if (s === 0) throw new MediaWireError("ACK stream handle must be > 0.");
  const out = new Uint8Array(MEDIA_ACK_BYTES);
  const view = new DataView(out.buffer);
  view.setUint8(0, MEDIA_WIRE_VERSION);
  view.setUint8(1, MediaRecordType.ACK);
  view.setUint16(2, 0, true);
  view.setUint32(4, s, true);
  view.setUint32(8, assertU32(epoch, "epoch"), true);
  view.setUint32(12, assertU32(sequence, "sequence"), true);
  return out;
}

export function readAckRecord(bytes: Uint8Array): MediaAckRecord {
  assertVersion(bytes);
  if (bytes[1] !== MediaRecordType.ACK || bytes.byteLength !== MEDIA_ACK_BYTES) {
    throw new MediaWireError(`Invalid ACK record (${bytes.byteLength} bytes).`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, MEDIA_ACK_BYTES);
  if (view.getUint16(2, true) !== 0) throw new MediaWireError("Non-zero reserved bytes in ACK.");
  const stream = view.getUint32(4, true);
  if (stream === 0) throw new MediaWireError("ACK stream handle must be > 0.");
  return {
    type: MediaRecordType.ACK,
    stream,
    epoch: view.getUint32(8, true),
    sequence: view.getUint32(12, true),
  };
}

export function encodeKeyReqRecord(stream: number, epoch: number): Uint8Array {
  const s = assertU32(stream, "stream");
  if (s === 0) throw new MediaWireError("KEYREQ stream handle must be > 0.");
  const out = new Uint8Array(MEDIA_KEYREQ_BYTES);
  const view = new DataView(out.buffer);
  view.setUint8(0, MEDIA_WIRE_VERSION);
  view.setUint8(1, MediaRecordType.KEYREQ);
  view.setUint16(2, 0, true);
  view.setUint32(4, s, true);
  view.setUint32(8, assertU32(epoch, "epoch"), true);
  return out;
}

export function readKeyReqRecord(bytes: Uint8Array): MediaKeyReqRecord {
  assertVersion(bytes);
  if (bytes[1] !== MediaRecordType.KEYREQ || bytes.byteLength !== MEDIA_KEYREQ_BYTES) {
    throw new MediaWireError(`Invalid KEYREQ record (${bytes.byteLength} bytes).`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, MEDIA_KEYREQ_BYTES);
  if (view.getUint16(2, true) !== 0) throw new MediaWireError("Non-zero reserved bytes in KEYREQ.");
  const stream = view.getUint32(4, true);
  if (stream === 0) throw new MediaWireError("KEYREQ stream handle must be > 0.");
  return {
    type: MediaRecordType.KEYREQ,
    stream,
    epoch: view.getUint32(8, true),
  };
}

export function encodeRateRecord(record: Omit<MediaRateRecord, "type">): Uint8Array {
  const s = assertU32(record.stream, "stream");
  if (s === 0) throw new MediaWireError("RATE stream handle must be > 0.");
  const out = new Uint8Array(MEDIA_RATE_BYTES);
  const view = new DataView(out.buffer);
  view.setUint8(0, MEDIA_WIRE_VERSION);
  view.setUint8(1, MediaRecordType.RATE);
  view.setUint16(2, assertU16(record.maxLongSide, "maxLongSide"), true);
  view.setUint32(4, s, true);
  view.setUint32(8, assertU32(record.maxBitrateBps, "maxBitrateBps"), true);
  view.setUint16(12, assertU16(record.maxFps, "maxFps"), true);
  view.setUint16(14, 0, true);
  return out;
}

export function readRateRecord(bytes: Uint8Array): MediaRateRecord {
  assertVersion(bytes);
  if (bytes[1] !== MediaRecordType.RATE || bytes.byteLength !== MEDIA_RATE_BYTES) {
    throw new MediaWireError(`Invalid RATE record (${bytes.byteLength} bytes).`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, MEDIA_RATE_BYTES);
  if (view.getUint16(14, true) !== 0) throw new MediaWireError("Non-zero reserved bytes in RATE.");
  const stream = view.getUint32(4, true);
  if (stream === 0) throw new MediaWireError("RATE stream handle must be > 0.");
  return {
    type: MediaRecordType.RATE,
    stream,
    maxLongSide: view.getUint16(2, true),
    maxBitrateBps: view.getUint32(8, true),
    maxFps: view.getUint16(12, true),
  };
}

export function encodePosterRecord(
  header: Omit<MediaPosterHeader, "payloadLength">,
  payload: Uint8Array,
): Uint8Array {
  const payloadLength = payload.byteLength;
  if (payloadLength < 1 || payloadLength > MEDIA_MAX_POSTER_PAYLOAD_BYTES) {
    throw new MediaWireError(`Poster payload length out of range: ${payloadLength}`);
  }
  const s = assertU32(header.stream, "stream");
  if (s === 0) throw new MediaWireError("POSTER stream handle must be > 0.");
  const out = new Uint8Array(MEDIA_POSTER_HEADER_BYTES + payloadLength);
  const view = new DataView(out.buffer);
  view.setUint8(0, MEDIA_WIRE_VERSION);
  view.setUint8(1, MediaRecordType.POSTER);
  view.setUint8(2, assertPosterMime(header.mime));
  view.setUint8(3, 0);
  view.setUint32(4, s, true);
  view.setUint32(8, assertU32(header.epoch, "epoch"), true);
  view.setUint16(12, assertDimension(header.width, "width"), true);
  view.setUint16(14, assertDimension(header.height, "height"), true);
  view.setUint32(16, payloadLength, true);
  out.set(payload, MEDIA_POSTER_HEADER_BYTES);
  return out;
}

export function readPosterRecord(bytes: Uint8Array): MediaPosterRecord {
  assertVersion(bytes);
  if (bytes[1] !== MediaRecordType.POSTER || bytes.byteLength < MEDIA_POSTER_HEADER_BYTES + 1) {
    throw new MediaWireError(`Invalid POSTER record (${bytes.byteLength} bytes).`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, MEDIA_POSTER_HEADER_BYTES);
  const mime = assertPosterMime(view.getUint8(2));
  if (view.getUint8(3) !== 0) throw new MediaWireError("Non-zero reserved byte in POSTER.");
  const stream = view.getUint32(4, true);
  if (stream === 0) throw new MediaWireError("POSTER stream handle must be > 0.");
  const epoch = view.getUint32(8, true);
  const width = assertDimension(view.getUint16(12, true), "width");
  const height = assertDimension(view.getUint16(14, true), "height");
  const payloadLength = view.getUint32(16, true);
  if (
    payloadLength < 1 ||
    payloadLength > MEDIA_MAX_POSTER_PAYLOAD_BYTES ||
    bytes.byteLength !== MEDIA_POSTER_HEADER_BYTES + payloadLength
  ) {
    throw new MediaWireError(
      `Invalid POSTER payload length ${payloadLength} for message of ${bytes.byteLength} bytes.`,
    );
  }
  return {
    type: MediaRecordType.POSTER,
    header: { mime, stream, epoch, width, height, payloadLength },
    payload: bytes.subarray(MEDIA_POSTER_HEADER_BYTES),
  };
}

export function encodeControlRecord<T extends MediaControlRecord>(record: T): Uint8Array {
  const stream = assertU32(record.stream, "stream");
  const bodyBytes = utf8Encoder.encode(JSON.stringify(record.body));
  if (bodyBytes.byteLength > MEDIA_MAX_CONTROL_BODY_BYTES) {
    throw new MediaWireError(`Control record body too large (${bodyBytes.byteLength} bytes).`);
  }
  const out = new Uint8Array(MEDIA_CONTROL_HEADER_BYTES + bodyBytes.byteLength);
  const view = new DataView(out.buffer);
  view.setUint8(0, MEDIA_WIRE_VERSION);
  view.setUint8(1, record.type);
  view.setUint16(2, 0, true);
  view.setUint32(4, stream, true);
  view.setUint32(8, bodyBytes.byteLength, true);
  out.set(bodyBytes, MEDIA_CONTROL_HEADER_BYTES);
  return out;
}

function readControlJson(
  bytes: Uint8Array,
  expectedType: number,
): { stream: number; parsed: unknown } {
  assertVersion(bytes);
  if (bytes[1] !== expectedType || bytes.byteLength < MEDIA_CONTROL_HEADER_BYTES) {
    throw new MediaWireError(`Invalid control record type ${bytes[1]} (expected ${expectedType}).`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, MEDIA_CONTROL_HEADER_BYTES);
  if (view.getUint16(2, true) !== 0) {
    throw new MediaWireError("Non-zero reserved bytes in control header.");
  }
  const stream = view.getUint32(4, true);
  const bodyLength = view.getUint32(8, true);
  if (
    bodyLength > MEDIA_MAX_CONTROL_BODY_BYTES ||
    bytes.byteLength !== MEDIA_CONTROL_HEADER_BYTES + bodyLength
  ) {
    throw new MediaWireError(
      `Invalid control body length ${bodyLength} for message of ${bytes.byteLength} bytes.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decoder.decode(bytes.subarray(MEDIA_CONTROL_HEADER_BYTES)));
  } catch {
    throw new MediaWireError("Malformed UTF-8/JSON in control record body.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new MediaWireError("Control record body must be a JSON object.");
  }
  return { stream, parsed };
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new MediaWireError(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function reqNumber(obj: Record<string, unknown>, key: string): number {
  const v = obj[key];
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new MediaWireError(`Expected finite number for ${key}.`);
  }
  return v;
}

function reqInt(obj: Record<string, unknown>, key: string, min = 0): number {
  const v = reqNumber(obj, key);
  if (!Number.isInteger(v) || v < min) {
    throw new MediaWireError(`Expected integer >= ${min} for ${key}.`);
  }
  return v;
}

function reqString(obj: Record<string, unknown>, key: string, max = 512): string {
  const v = obj[key];
  if (typeof v !== "string" || v.length === 0 || v.length > max) {
    throw new MediaWireError(`Expected non-empty string for ${key}.`);
  }
  return v;
}

function optString(obj: Record<string, unknown>, key: string, max = 512): string | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string" || v.length === 0 || v.length > max) {
    throw new MediaWireError(`Invalid string for ${key}.`);
  }
  return v;
}

function parseConfigBody(raw: unknown): MediaConfigBody {
  const o = asObject(raw, "CONFIG");
  const epoch = assertU32(reqInt(o, "epoch"), "epoch");
  const codec = assertCodec(reqInt(o, "codec", 1));
  const viewportWidth = reqNumber(o, "viewportWidth");
  const viewportHeight = reqNumber(o, "viewportHeight");
  if (viewportWidth <= 0 || viewportHeight <= 0) {
    throw new MediaWireError("CONFIG viewport dimensions must be positive.");
  }
  const captureWidth = assertDimension(reqInt(o, "captureWidth", 1), "captureWidth");
  const captureHeight = assertDimension(reqInt(o, "captureHeight", 1), "captureHeight");
  const deviceScaleFactor = reqNumber(o, "deviceScaleFactor");
  if (deviceScaleFactor <= 0 || deviceScaleFactor > 16) {
    throw new MediaWireError("CONFIG deviceScaleFactor out of range.");
  }
  const geometryRevision = reqInt(o, "geometryRevision", 0);
  const captureRevision =
    o.captureRevision !== undefined ? reqInt(o, "captureRevision", 0) : undefined;
  let crop: MediaCropRect | undefined;
  if (o.crop !== undefined) {
    const c = asObject(o.crop, "CONFIG.crop");
    crop = {
      x: reqNumber(c, "x"),
      y: reqNumber(c, "y"),
      width: reqNumber(c, "width"),
      height: reqNumber(c, "height"),
    };
    if (crop.x < 0 || crop.y < 0 || crop.width <= 0 || crop.height <= 0) {
      throw new MediaWireError("Invalid CONFIG.crop rect.");
    }
  }
  if (o.displayWindow !== undefined && o.displayWindow !== true) {
    throw new MediaWireError("CONFIG.displayWindow is present only as true.");
  }
  return {
    epoch,
    codec,
    viewportWidth,
    viewportHeight,
    captureWidth,
    captureHeight,
    deviceScaleFactor,
    geometryRevision,
    ...(captureRevision !== undefined ? { captureRevision } : {}),
    ...(crop ? { crop } : {}),
    ...(o.displayWindow === true ? { displayWindow: true as const } : {}),
  };
}

const VALID_STATES = new Set<MediaStreamLifecycleState>([
  "starting",
  "live",
  "asleep",
  "protected",
  "failed",
]);

function parseStateBody(raw: unknown): MediaStateBody {
  const o = asObject(raw, "STATE");
  const state = reqString(o, "state", 32) as MediaStreamLifecycleState;
  if (!VALID_STATES.has(state)) {
    throw new MediaWireError(`Invalid stream state: ${state}`);
  }
  const epoch = assertU32(reqInt(o, "epoch"), "epoch");
  const reason = optString(o, "reason", 256);
  if (state === "protected" && reason === undefined) {
    throw new MediaWireError("A protected STATE carries its reason.");
  }
  return { state, epoch, ...(reason ? { reason } : {}) };
}

/** Refuses any key a strict body does not define. */
function onlyKeys(obj: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new MediaWireError(`Unknown ${label} key: ${key}`);
  }
}

// Bounds match the Home's schemas: browser surface and tab IDs travel up to 256 characters, app
// keys up to 255, every other ID up to 128.
const MEDIA_MAX_ID_LENGTH = 128;
const MEDIA_MAX_SURFACE_ID_LENGTH = 256;
const MEDIA_MAX_APP_KEY_LENGTH = 255;

function parseDisplaySource(raw: unknown): MediaDisplaySource {
  const o = asObject(raw, "SUBSCRIBE.target.source");
  switch (o.kind) {
    case "task-session": {
      onlyKeys(o, ["kind", "sessionId", "appKey"], "task-session source");
      const sessionId = reqString(o, "sessionId", MEDIA_MAX_ID_LENGTH);
      const appKey = optString(o, "appKey", MEDIA_MAX_APP_KEY_LENGTH);
      return { kind: "task-session", sessionId, ...(appKey !== undefined ? { appKey } : {}) };
    }
    case "owner-view": {
      onlyKeys(o, ["kind", "viewId", "generation"], "owner-view source");
      const viewId = reqString(o, "viewId", MEDIA_MAX_ID_LENGTH);
      const generation = reqInt(o, "generation", 1);
      if (!Number.isSafeInteger(generation)) {
        throw new MediaWireError("owner-view generation must be a safe integer.");
      }
      return { kind: "owner-view", viewId, generation };
    }
    case "tab":
      onlyKeys(o, ["kind", "tabId"], "tab source");
      return { kind: "tab", tabId: reqString(o, "tabId", MEDIA_MAX_SURFACE_ID_LENGTH) };
    default:
      throw new MediaWireError("Unknown SUBSCRIBE display source kind.");
  }
}

function parseSubscribeTarget(raw: unknown): MediaSubscribeTarget {
  const o = asObject(raw, "SUBSCRIBE.target");
  switch (o.kind) {
    case "browser":
      onlyKeys(o, ["kind", "sessionId", "surfaceId"], "browser target");
      return {
        kind: "browser",
        sessionId: reqString(o, "sessionId", MEDIA_MAX_ID_LENGTH),
        surfaceId: reqString(o, "surfaceId", MEDIA_MAX_SURFACE_ID_LENGTH),
      };
    case "display":
      onlyKeys(o, ["kind", "source"], "display target");
      return { kind: "display", source: parseDisplaySource(o.source) };
    default:
      throw new MediaWireError("Unknown SUBSCRIBE target kind.");
  }
}

function parseSubscribeBody(raw: unknown): MediaSubscribeBody {
  const o = asObject(raw, "SUBSCRIBE");
  onlyKeys(o, ["requestId", "target", "mode", "maxLongSide", "viewLongSide"], "SUBSCRIBE");
  const requestId = reqString(o, "requestId", MEDIA_MAX_ID_LENGTH);
  const target = parseSubscribeTarget(o.target);
  const mode = reqString(o, "mode", 16);
  if (mode !== "control" && mode !== "watch") {
    throw new MediaWireError(`Invalid SUBSCRIBE mode: ${mode}`);
  }
  return {
    requestId,
    target,
    mode,
    maxLongSide: assertDimension(reqInt(o, "maxLongSide", 1), "maxLongSide"),
    viewLongSide: assertDimension(reqInt(o, "viewLongSide", 1), "viewLongSide"),
  };
}

function parseUnsubscribeBody(raw: unknown): MediaUnsubscribeBody {
  const o = asObject(raw, "UNSUBSCRIBE");
  const stream = o.stream !== undefined ? assertU32(reqInt(o, "stream", 1), "stream") : undefined;
  const requestId = optString(o, "requestId", 128);
  if (stream === undefined && requestId === undefined) {
    throw new MediaWireError("UNSUBSCRIBE requires stream or requestId.");
  }
  return {
    ...(stream !== undefined ? { stream } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
  };
}

function parseOpenBody(raw: unknown): MediaOpenBody {
  const o = asObject(raw, "OPEN");
  const sessionId = optString(o, "sessionId", 128);
  const surfaceId = optString(o, "surfaceId", 256);
  const requestId = optString(o, "requestId", 128);
  const codec = o.codec !== undefined ? assertCodec(reqInt(o, "codec", 1)) : undefined;
  return {
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(surfaceId !== undefined ? { surfaceId } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    ...(codec !== undefined ? { codec } : {}),
  };
}

function parseCloseBody(raw: unknown): MediaCloseBody {
  const o = asObject(raw, "CLOSE");
  const reason = optString(o, "reason", 256);
  const code = o.code !== undefined ? reqInt(o, "code", 0) : undefined;
  const requestId = optString(o, "requestId", 128);
  let tryAgain: boolean | undefined;
  if (o.tryAgain !== undefined) {
    if (typeof o.tryAgain !== "boolean") {
      throw new MediaWireError("Expected boolean for CLOSE.tryAgain.");
    }
    tryAgain = o.tryAgain;
  }
  return {
    ...(reason !== undefined ? { reason } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    ...(tryAgain !== undefined ? { tryAgain } : {}),
  };
}

/** Full record decoder (zero-copy payload subarray for FRAME and POSTER). */
export function decodeMediaRecord(bytes: Uint8Array): MediaRecord {
  const peek = peekMediaRecord(bytes);
  switch (peek.type) {
    case MediaRecordType.FRAME: {
      const header = readFrameHeader(bytes);
      return {
        type: MediaRecordType.FRAME,
        header,
        payload: bytes.subarray(MEDIA_FRAME_HEADER_BYTES),
      };
    }
    case MediaRecordType.ACK:
      return readAckRecord(bytes);
    case MediaRecordType.KEYREQ:
      return readKeyReqRecord(bytes);
    case MediaRecordType.RATE:
      return readRateRecord(bytes);
    case MediaRecordType.POSTER:
      return readPosterRecord(bytes);
    case MediaRecordType.OPEN: {
      const { stream, parsed } = readControlJson(bytes, MediaRecordType.OPEN);
      return { type: MediaRecordType.OPEN, stream, body: parseOpenBody(parsed) };
    }
    case MediaRecordType.CONFIG: {
      const { stream, parsed } = readControlJson(bytes, MediaRecordType.CONFIG);
      return { type: MediaRecordType.CONFIG, stream, body: parseConfigBody(parsed) };
    }
    case MediaRecordType.STATE: {
      const { stream, parsed } = readControlJson(bytes, MediaRecordType.STATE);
      return { type: MediaRecordType.STATE, stream, body: parseStateBody(parsed) };
    }
    case MediaRecordType.SUBSCRIBE: {
      const { stream, parsed } = readControlJson(bytes, MediaRecordType.SUBSCRIBE);
      return { type: MediaRecordType.SUBSCRIBE, stream, body: parseSubscribeBody(parsed) };
    }
    case MediaRecordType.UNSUBSCRIBE: {
      const { stream, parsed } = readControlJson(bytes, MediaRecordType.UNSUBSCRIBE);
      return { type: MediaRecordType.UNSUBSCRIBE, stream, body: parseUnsubscribeBody(parsed) };
    }
    case MediaRecordType.CLOSE: {
      const { stream, parsed } = readControlJson(bytes, MediaRecordType.CLOSE);
      return { type: MediaRecordType.CLOSE, stream, body: parseCloseBody(parsed) };
    }
  }
}
