import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, type WriteStream } from "node:fs";
import { once } from "node:events";
import { createGunzip } from "node:zlib";

const tarBlockSize = 512;
const unsupportedPaxKeys = new Set(["linkpath", "path", "size"]);
const maxPaxRecordBytes = 64 * 1_024;

function isZeroBlock(block: Buffer): boolean {
  for (let index = 0; index < block.byteLength; index += 1) {
    if (block[index] !== 0) return false;
  }
  return true;
}

function parseTarString(block: Buffer, start: number, length: number): string {
  const slice = block.subarray(start, start + length);
  const terminator = slice.indexOf(0);
  return slice.subarray(0, terminator >= 0 ? terminator : length).toString("utf8");
}

function parseTarOctal(block: Buffer, start: number, length: number): number {
  const raw = parseTarString(block, start, length).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/u.test(raw)) {
    throw new Error("The Antigravity archive contains an invalid tar header");
  }
  const value = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("The Antigravity archive contains an invalid tar header");
  }
  return value;
}

function verifyTarChecksum(header: Buffer): void {
  const expected = parseTarOctal(header, 148, 8);
  let actual = 0;
  for (let index = 0; index < tarBlockSize; index += 1) {
    actual += index >= 148 && index < 156 ? 32 : header[index]!;
  }
  if (actual !== expected) {
    throw new Error("The Antigravity archive contains a corrupt tar header");
  }
}

function normalizeTarMemberName(header: Buffer): string {
  const name = parseTarString(header, 0, 100);
  const prefix = parseTarString(header, 345, 155);
  const combined = prefix ? `${prefix}/${name}` : name;
  return combined.startsWith("./") ? combined.slice(2) : combined;
}

function assertSafePaxRecord(payload: Buffer): void {
  const text = payload.toString("utf8");
  let offset = 0;
  while (offset < text.length) {
    const space = text.indexOf(" ", offset);
    if (space < 0) throw new Error("The Antigravity archive contains an invalid PAX header");
    const length = Number.parseInt(text.slice(offset, space), 10);
    if (!Number.isSafeInteger(length) || length <= space - offset + 1) {
      throw new Error("The Antigravity archive contains an invalid PAX header");
    }
    const end = offset + length;
    if (end > text.length) {
      throw new Error("The Antigravity archive contains an invalid PAX header");
    }
    const record = text.slice(space + 1, end).replace(/\n$/u, "");
    const equals = record.indexOf("=");
    if (equals > 0 && unsupportedPaxKeys.has(record.slice(0, equals))) {
      throw new Error("The Antigravity archive contains unsupported PAX overrides");
    }
    offset = end;
  }
}

export interface ExtractedAntigravityExecutable {
  readonly sha256: string;
  readonly sizeBytes: number;
}

/**
 * Streams a verified `.tar.gz` and writes its one regular member, `name`, to
 * `destination`. Any other member, link, device, directory, PAX path or size
 * override, or trailing data is refused. Built purely on `node:zlib`, so the
 * Runner bundle needs no `tar` binary or native unzipper.
 */
export async function extractAntigravityExecutable(input: {
  readonly archive: string;
  readonly destination: string;
  readonly maximumBytes: number;
  readonly name: string;
  readonly signal: AbortSignal;
}): Promise<ExtractedAntigravityExecutable> {
  const { signal } = input;
  const digest = createHash("sha256");
  let output: WriteStream | undefined;
  let activeOutput: WriteStream | undefined;
  let memberBytes: number | undefined;
  let remainingFileBytes = 0;
  let remainingPaddingBytes = 0;
  let remainingPaxBytes = 0;
  let paxChunks: Buffer[] = [];
  let pending = Buffer.alloc(0);
  let eofZeroBlocks = 0;
  let writeError: Error | undefined;

  const source = createReadStream(input.archive, { signal });
  const gunzip = createGunzip();
  source.on("error", (error) => {
    gunzip.destroy(error);
  });
  source.pipe(gunzip);

  const consumeChunk = async (chunk: Buffer): Promise<void> => {
    signal.throwIfAborted();
    if (writeError) throw writeError;
    let offset = 0;
    while (offset < chunk.byteLength) {
      if (remainingPaxBytes > 0) {
        const take = Math.min(remainingPaxBytes, chunk.byteLength - offset);
        paxChunks.push(Buffer.from(chunk.subarray(offset, offset + take)));
        remainingPaxBytes -= take;
        offset += take;
        if (remainingPaxBytes === 0) {
          assertSafePaxRecord(Buffer.concat(paxChunks));
          paxChunks = [];
        }
        continue;
      }
      if (remainingFileBytes > 0) {
        const take = Math.min(remainingFileBytes, chunk.byteLength - offset);
        const slice = chunk.subarray(offset, offset + take);
        offset += take;
        remainingFileBytes -= take;
        if (activeOutput) {
          digest.update(slice);
          const ok = activeOutput.write(slice);
          if (!ok) await once(activeOutput, "drain");
          if (writeError) throw writeError;
          if (remainingFileBytes === 0) {
            activeOutput.end();
            activeOutput = undefined;
          }
        }
        continue;
      }
      if (remainingPaddingBytes > 0) {
        const drop = Math.min(remainingPaddingBytes, chunk.byteLength - offset);
        remainingPaddingBytes -= drop;
        offset += drop;
        continue;
      }
      const need = tarBlockSize - pending.byteLength;
      const take = Math.min(need, chunk.byteLength - offset);
      const next = chunk.subarray(offset, offset + take);
      offset += take;
      pending = pending.byteLength === 0 ? Buffer.from(next) : Buffer.concat([pending, next]);
      if (pending.byteLength < tarBlockSize) break;
      const header = pending;
      pending = Buffer.alloc(0);
      if (isZeroBlock(header)) {
        eofZeroBlocks += 1;
        continue;
      }
      if (eofZeroBlocks > 0) {
        throw new Error("The Antigravity archive contains unexpected trailing data");
      }
      verifyTarChecksum(header);
      const typeFlag = header[156]!;
      const size = parseTarOctal(header, 124, 12);
      const paddedSize = Math.ceil(size / tarBlockSize) * tarBlockSize;
      // Go and bsdtar can emit PAX `x`/`g` records; none may rename or resize a member.
      if (typeFlag === 0x78 || typeFlag === 0x67) {
        if (size > maxPaxRecordBytes) {
          throw new Error("The Antigravity archive contains an oversized PAX header");
        }
        remainingPaxBytes = size;
        remainingPaddingBytes = paddedSize - size;
        paxChunks = [];
        continue;
      }
      // Regular files only (`0` or `\0`).
      if (typeFlag !== 0x30 && typeFlag !== 0x00) {
        throw new Error("The Antigravity archive contains unexpected members");
      }
      if (normalizeTarMemberName(header) !== input.name || output) {
        throw new Error("The Antigravity archive contains unexpected members");
      }
      if (size === 0 || size > input.maximumBytes) {
        throw new Error(`The Antigravity archive member ${input.name} is invalid`);
      }
      memberBytes = size;
      output = createWriteStream(input.destination, { flags: "wx", mode: 0o700 });
      output.on("error", (error) => {
        writeError ??= error;
      });
      activeOutput = output;
      remainingFileBytes = size;
      remainingPaddingBytes = paddedSize - size;
    }
  };

  try {
    for await (const raw of gunzip) {
      await consumeChunk(raw as Buffer);
    }
    if (
      pending.byteLength > 0 ||
      remainingFileBytes > 0 ||
      remainingPaddingBytes > 0 ||
      remainingPaxBytes > 0 ||
      eofZeroBlocks < 2
    ) {
      throw new Error("The Antigravity archive ended unexpectedly");
    }
    if (!output || memberBytes === undefined) {
      throw new Error(`The Antigravity archive does not contain ${input.name}`);
    }
    // Windows cannot move or run a file while this process still holds it open.
    if (!output.closed) await once(output, "close");
    if (writeError) throw writeError;
    return { sha256: digest.digest("hex"), sizeBytes: memberBytes };
  } catch (error) {
    source.destroy();
    gunzip.destroy();
    const pendingOutput = output;
    if (pendingOutput) {
      await new Promise<void>((resolveClose) => {
        if (pendingOutput.closed) return resolveClose();
        pendingOutput.once("close", resolveClose);
        pendingOutput.destroy();
      });
    }
    throw error;
  }
}
