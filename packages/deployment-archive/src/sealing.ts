import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { Transform, type TransformCallback } from "node:stream";

/**
 * A sealed archive: a plaintext header, then chunks.
 *
 *   header = magic "OSDEPARC" | version u8 = 1 | chunkSize u32 | salt[32]
 *            | archiveId length u16 | archiveId | deploymentId length u16 | deploymentId
 *   chunk  = final u8 | length u32 | ciphertext[length] | tag[16]
 *
 * Each archive seals under its own key, HKDF(caller's key, salt), so one caller key serves many
 * archives without ever reusing a nonce. A chunk's nonce is its index; the whole header, the
 * index and the final flag are its authenticated data. Reordered, spliced, truncated or extended
 * chunks, a changed header, and a wrong key all fail.
 */
const magic = Buffer.from("OSDEPARC", "ascii");
const version = 1;
const tagBytes = 16;
const saltBytes = 32;
const keyBytes = 32;
export const defaultSealedChunkBytes = 1024 * 1024;
const maximumChunkBytes = 16 * 1024 * 1024;
const maximumIdBytes = 256;

export interface SealedArchiveHeader {
  readonly archiveId: string;
  readonly deploymentId: string;
}

/** The sealed archive is not authentic under this key: it was altered, cut short, or the key is wrong. */
export class SealedArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SealedArchiveError";
  }
}

function archiveKey(key: Buffer, salt: Buffer): Buffer {
  if (key.byteLength !== keyBytes) throw new TypeError("An archive key must be 32 bytes");
  return Buffer.from(hkdfSync("sha256", key, salt, "opensteer-deployment-archive-v1", keyBytes));
}

function nonce(index: bigint): Buffer {
  const value = Buffer.alloc(12);
  value.writeBigUInt64BE(index, 4);
  return value;
}

function associated(header: Buffer, index: bigint, final: boolean): Buffer {
  const trailer = Buffer.alloc(9);
  trailer.writeBigUInt64BE(index, 0);
  trailer.writeUInt8(final ? 1 : 0, 8);
  return Buffer.concat([header, trailer]);
}

function encodeId(value: string): Buffer {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.byteLength < 1 || bytes.byteLength > maximumIdBytes)
    throw new TypeError("Archive identifiers must be 1 to 256 bytes");
  const length = Buffer.alloc(2);
  length.writeUInt16BE(bytes.byteLength);
  return Buffer.concat([length, bytes]);
}

/** Encrypts a plaintext container stream under the caller's 32-byte key. */
export function sealArchive(
  key: Buffer,
  header: SealedArchiveHeader,
  options: { readonly chunkBytes?: number } = {},
): Transform {
  const chunkBytes = options.chunkBytes ?? defaultSealedChunkBytes;
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > maximumChunkBytes)
    throw new TypeError("Sealed chunk size is out of range");
  const salt = randomBytes(saltBytes);
  const subkey = archiveKey(key, salt);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(chunkBytes);
  const headerBytes = Buffer.concat([
    magic,
    Buffer.from([version]),
    size,
    salt,
    encodeId(header.archiveId),
    encodeId(header.deploymentId),
  ]);
  let index = 0n;
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let wroteHeader = false;
  const seal = (stream: Transform, plaintext: Buffer, final: boolean) => {
    if (!wroteHeader) {
      stream.push(headerBytes);
      wroteHeader = true;
    }
    const cipher = createCipheriv("aes-256-gcm", subkey, nonce(index));
    cipher.setAAD(associated(headerBytes, index, final));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const frame = Buffer.alloc(5);
    frame.writeUInt8(final ? 1 : 0, 0);
    frame.writeUInt32BE(ciphertext.byteLength, 1);
    stream.push(Buffer.concat([frame, ciphertext, cipher.getAuthTag()]));
    index += 1n;
  };
  return new Transform({
    transform(chunk: Buffer, _encoding, callback: TransformCallback) {
      pending.push(chunk);
      pendingBytes += chunk.byteLength;
      if (pendingBytes > chunkBytes) {
        let all = Buffer.concat(pending);
        // Keep at least one byte back: the last chunk is always sealed as final in flush.
        while (all.byteLength > chunkBytes) {
          seal(this, all.subarray(0, chunkBytes), false);
          all = all.subarray(chunkBytes);
        }
        pending = [all];
        pendingBytes = all.byteLength;
      }
      callback();
    },
    flush(callback: TransformCallback) {
      seal(this, Buffer.concat(pending), true);
      pending = [];
      callback();
    },
  });
}

/** Decrypts a sealed archive, releasing each chunk only after it authenticates. */
export function openArchive(
  key: Buffer,
  options: { readonly onHeader?: (header: SealedArchiveHeader) => void } = {},
): Transform {
  if (key.byteLength !== keyBytes) throw new TypeError("An archive key must be 32 bytes");
  let buffered: Buffer = Buffer.alloc(0);
  let headerBytes: Buffer | undefined;
  let subkey: Buffer | undefined;
  let chunkBytes = 0;
  let index = 0n;
  let finished = false;
  const readHeader = (): boolean => {
    const fixed = magic.byteLength + 1 + 4 + saltBytes;
    if (buffered.byteLength < fixed + 2) return false;
    if (!buffered.subarray(0, magic.byteLength).equals(magic))
      throw new SealedArchiveError("This is not a sealed Opensteer archive");
    if (buffered.readUInt8(magic.byteLength) !== version)
      throw new SealedArchiveError("This sealed archive's version is not one this build reads");
    chunkBytes = buffered.readUInt32BE(magic.byteLength + 1);
    if (chunkBytes < 1 || chunkBytes > maximumChunkBytes)
      throw new SealedArchiveError("This sealed archive's chunk size is not valid");
    const salt = buffered.subarray(magic.byteLength + 5, fixed);
    let offset = fixed;
    const ids: string[] = [];
    for (let field = 0; field < 2; field += 1) {
      if (buffered.byteLength < offset + 2) return false;
      const length = buffered.readUInt16BE(offset);
      if (length < 1 || length > maximumIdBytes)
        throw new SealedArchiveError("This sealed archive's header is not valid");
      if (buffered.byteLength < offset + 2 + length) return false;
      ids.push(buffered.subarray(offset + 2, offset + 2 + length).toString("utf8"));
      offset += 2 + length;
    }
    headerBytes = Buffer.from(buffered.subarray(0, offset));
    subkey = archiveKey(key, Buffer.from(salt));
    buffered = buffered.subarray(offset);
    options.onHeader?.({ archiveId: ids[0]!, deploymentId: ids[1]! });
    return true;
  };
  return new Transform({
    transform(chunk: Buffer, _encoding, callback: TransformCallback) {
      try {
        buffered = buffered.byteLength ? Buffer.concat([buffered, chunk]) : chunk;
        if (!headerBytes && !readHeader()) return callback();
        for (;;) {
          if (buffered.byteLength === 0) break;
          if (finished) throw new SealedArchiveError("The sealed archive continues past its end");
          if (buffered.byteLength < 5) break;
          const final = buffered.readUInt8(0);
          const length = buffered.readUInt32BE(1);
          if (final > 1 || length > chunkBytes)
            throw new SealedArchiveError("A sealed archive chunk is not valid");
          if (buffered.byteLength < 5 + length + tagBytes) break;
          const decipher = createDecipheriv("aes-256-gcm", subkey!, nonce(index));
          decipher.setAAD(associated(headerBytes!, index, final === 1));
          decipher.setAuthTag(buffered.subarray(5 + length, 5 + length + tagBytes));
          let plaintext: Buffer;
          try {
            plaintext = Buffer.concat([
              decipher.update(buffered.subarray(5, 5 + length)),
              decipher.final(),
            ]);
          } catch {
            throw new SealedArchiveError(
              "The sealed archive is not authentic: it was altered, or the key is wrong",
            );
          }
          buffered = buffered.subarray(5 + length + tagBytes);
          index += 1n;
          if (final === 1) finished = true;
          if (plaintext.byteLength) this.push(plaintext);
        }
        callback();
      } catch (error) {
        callback(error as Error);
      }
    },
    flush(callback: TransformCallback) {
      if (!finished || buffered.byteLength)
        return callback(new SealedArchiveError("The sealed archive was cut short"));
      callback();
    },
  });
}
