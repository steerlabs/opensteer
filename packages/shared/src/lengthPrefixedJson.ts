/**
 * JSON over a byte stream: a 4-byte big-endian length, then that many bytes of
 * UTF-8 JSON. The computer use helper socket and the shell helper's init frame
 * both speak it, and their native ends read exactly this layout.
 */

const headerBytes = 4;

export function encodeLengthPrefixedJson(value: unknown, maxBodyBytes: number): Buffer {
  const json = JSON.stringify(value);
  const byteLength = Buffer.byteLength(json, "utf8");
  if (byteLength > maxBodyBytes) {
    throw new Error(`A length-prefixed JSON frame exceeds ${maxBodyBytes} bytes`);
  }
  const frame = Buffer.allocUnsafe(headerBytes + byteLength);
  frame.writeUInt32BE(byteLength, 0);
  frame.write(json, headerBytes, byteLength, "utf8");
  return frame;
}

/**
 * Reassembles frames from arbitrary chunks.
 *
 * The announced length is checked before anything is buffered for it — a
 * reader that trusted an attacker-sized header would allocate whatever it was
 * told to — and the JSON is never parsed before its whole body has arrived, so
 * a partial frame is a partial read rather than a partial object.
 */
export class LengthPrefixedFrameReader {
  readonly #maxBodyBytes: number;
  readonly #chunks: Buffer[] = [];
  #bufferedBytes = 0;
  #expectedLength: number | null = null;

  constructor(maxBodyBytes: number) {
    this.#maxBodyBytes = maxBodyBytes;
  }

  /** Every whole frame this chunk completed, in order. */
  push(chunk: Buffer): Buffer[] {
    if (chunk.length === 0) return [];
    this.#chunks.push(chunk);
    this.#bufferedBytes += chunk.length;
    const frames: Buffer[] = [];
    for (;;) {
      if (this.#expectedLength === null) {
        if (this.#bufferedBytes < headerBytes) return frames;
        const length = this.#peekHeaderLength();
        if (length > this.#maxBodyBytes) {
          throw new Error(`A length-prefixed JSON frame exceeds ${this.#maxBodyBytes} bytes`);
        }
        this.#expectedLength = length;
      }
      const length = this.#expectedLength;
      const totalNeeded = headerBytes + length;
      if (this.#bufferedBytes < totalNeeded) return frames;
      this.#expectedLength = null;
      frames.push(this.#consumeFrame(length, totalNeeded));
    }
  }

  #peekHeaderLength(): number {
    const first = this.#chunks[0]!;
    if (first.length >= headerBytes) return first.readUInt32BE(0);
    let value = 0;
    let remaining = headerBytes;
    for (let i = 0; i < this.#chunks.length && remaining > 0; i++) {
      const chunk = this.#chunks[i]!;
      const take = Math.min(remaining, chunk.length);
      for (let j = 0; j < take; j++) {
        value = value * 256 + chunk[j]!;
      }
      remaining -= take;
    }
    return value;
  }

  #consumeFrame(length: number, totalNeeded: number): Buffer {
    if (this.#chunks.length === 1) {
      const only = this.#chunks[0]!;
      const body = only.subarray(headerBytes, totalNeeded);
      if (only.length === totalNeeded) {
        this.#chunks.length = 0;
        this.#bufferedBytes = 0;
      } else {
        this.#chunks[0] = only.subarray(totalNeeded);
        this.#bufferedBytes -= totalNeeded;
      }
      return body;
    }

    const body = Buffer.allocUnsafe(length);
    let skip = headerBytes;
    let written = 0;
    let consumed = 0;
    while (consumed < this.#chunks.length && (skip > 0 || written < length)) {
      const chunk = this.#chunks[consumed]!;
      if (skip >= chunk.length) {
        skip -= chunk.length;
        consumed += 1;
        continue;
      }
      const start = skip;
      skip = 0;
      const available = chunk.length - start;
      const toCopy = Math.min(length - written, available);
      if (toCopy > 0) {
        chunk.copy(body, written, start, start + toCopy);
        written += toCopy;
      }
      const end = start + toCopy;
      if (end < chunk.length) {
        this.#chunks[consumed] = chunk.subarray(end);
        break;
      }
      consumed += 1;
    }
    if (consumed > 0) this.#chunks.splice(0, consumed);
    this.#bufferedBytes -= totalNeeded;
    return body;
  }
}

/** JSON control messages use the same bounded byte framing as media attachments. */
export class LengthPrefixedJsonReader {
  readonly #frames: LengthPrefixedFrameReader;
  constructor(maxBodyBytes: number) {
    this.#frames = new LengthPrefixedFrameReader(maxBodyBytes);
  }
  push(chunk: Buffer): unknown[] {
    return this.#frames.push(chunk).map((body) => JSON.parse(body.toString("utf8")));
  }
}
