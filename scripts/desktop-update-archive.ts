import { open, readFile, rename, rm } from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { constants, crc32, deflateRaw, inflateRaw } from "node:zlib";

/**
 * Rewrites the signed app's zip so that consecutive releases share most of their bytes. An update
 * downloads the parts of the new zip that the previous one lacks, and `ditto` makes two releases
 * differ far more than their apps do:
 *
 * - It stamps every entry with its build time, so an unchanged file still differs. Entries get a
 *   date derived from their content instead.
 * - Deflate carries state through a whole file, so one edit changes every compressed byte after
 *   it. The files that change in most releases are compressed in independent pieces instead, cut
 *   where their content says, so an edit changes only the pieces around it.
 *
 * Everything else keeps ditto's bytes: recompressing it would make every copy download it again.
 * The files, modes and links are untouched, which the release's signature checks then prove.
 */
export async function rewriteUpdateArchive(archive: string): Promise<void> {
  const zip = await readFile(archive);
  const { entries, directoryStart } = readEntries(zip);
  const next = `${archive}.next`;
  const file = await open(next, "wx");
  try {
    let position = 0;
    const write = async (bytes: Uint8Array) => {
      await file.writeFile(bytes);
      position += bytes.byteLength;
    };
    const directory: Buffer[] = [];
    let recompressed = 0;
    for (const entry of entries) {
      const { name, crc, central, local, descriptor } = entry;
      let { data } = entry;
      if (rebuiltEachRelease.test(name) && entry.method === deflated) {
        const content = await inflate(data);
        if (crc32(content) !== crc) throw new Error(`${name} is damaged in the archive`);
        data = await deflateInPieces(content);
        // ditto leaves the size out of the local header and writes it after the data.
        if (descriptor.length > 0) descriptor.writeUInt32LE(data.length, 8);
        else local.writeUInt32LE(data.length, 18);
        central.writeUInt32LE(data.length, 20);
        recompressed += 1;
      }
      if (!keepsBuildTime.test(name)) {
        const seconds = contentTime(crc);
        setEntryTime(local.subarray(10), local.subarray(30 + local.readUInt16LE(26)), seconds);
        // A comment may follow this one's extra fields, and its bytes can look like another.
        const extraAt = 46 + central.readUInt16LE(28);
        const extra = central.subarray(extraAt, extraAt + central.readUInt16LE(30));
        setEntryTime(central.subarray(12), extra, seconds);
      }
      central.writeUInt32LE(position, 42);
      directory.push(central);
      await write(local);
      await write(data);
      await write(descriptor);
    }
    if (recompressed === 0) throw new Error("The archive has none of the files to recompress");
    const end = Buffer.from(zip.subarray(directoryStart + sum(directory)));
    end.writeUInt32LE(position, 16);
    if (position + sum(directory) + end.length >= 0xffff_ffff)
      throw new Error("The archive is too large for a zip without zip64");
    await write(Buffer.concat(directory));
    await write(end);
    await file.close();
    await rename(next, archive);
  } catch (error) {
    await file.close().catch(() => undefined);
    await rm(next, { force: true });
    throw error;
  }
}

/** The app's own code, which is most of what a release changes. */
const rebuiltEachRelease =
  /^[^/]+\.app\/Contents\/Resources\/(?:app\.asar$|personal-runtime\/services\/[^/]+\.mjs$|personal-runtime\/bin\/(?:opensteer-[^/]+|browser-harness)$|(?:apple-data|computer-use|dictation|passwords|process-supervisor|runner)\/)/u;

/** macOS notices a replaced app by these dates. */
const keepsBuildTime = /^[^/]+\.app\/(?:Contents\/(?:Info\.plist)?)?$/u;

const deflated = 8;
const inflate = promisify(inflateRaw);
const deflate = promisify(deflateRaw);
const sum = (buffers: readonly Buffer[]) =>
  buffers.reduce((total, { length }) => total + length, 0);

interface Entry {
  readonly name: string;
  readonly method: number;
  readonly crc: number;
  /** Copies of its headers, to edit. */
  readonly central: Buffer;
  readonly local: Buffer;
  readonly data: Buffer;
  /** The sizes ditto writes after the data of an entry it streams; empty otherwise. */
  readonly descriptor: Buffer;
}

/** Reads a zip as `ditto` writes it, and refuses one with bytes it cannot account for. */
function readEntries(zip: Buffer): { entries: Entry[]; directoryStart: number } {
  const endAt = zip.length - 22;
  if (endAt < 0 || zip.readUInt32LE(endAt) !== 0x0605_4b50)
    throw new Error("The archive has no plain zip directory");
  const count = zip.readUInt16LE(endAt + 10);
  const directoryStart = zip.readUInt32LE(endAt + 16);
  const entries: Entry[] = [];
  let at = directoryStart;
  let expectedLocal = 0;
  for (let index = 0; index < count; index += 1) {
    if (zip.readUInt32LE(at) !== 0x0201_4b50) throw new Error("The zip directory is damaged");
    const nameLength = zip.readUInt16LE(at + 28);
    const length = 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    const localAt = zip.readUInt32LE(at + 42);
    if (localAt !== expectedLocal || zip.readUInt32LE(localAt) !== 0x0403_4b50)
      throw new Error(`${name} is not where the zip directory says`);
    const dataAt = localAt + 30 + zip.readUInt16LE(localAt + 26) + zip.readUInt16LE(localAt + 28);
    const dataEnd = dataAt + zip.readUInt32LE(at + 20);
    const streamed = (zip.readUInt16LE(at + 8) & 0x8) !== 0;
    if (streamed && zip.readUInt32LE(dataEnd) !== 0x0807_4b50)
      throw new Error(`${name} has no size after its data`);
    expectedLocal = dataEnd + (streamed ? 16 : 0);
    entries.push({
      name,
      method: zip.readUInt16LE(at + 10),
      crc: zip.readUInt32LE(at + 16),
      central: Buffer.from(zip.subarray(at, at + length)),
      local: Buffer.from(zip.subarray(localAt, dataAt)),
      data: zip.subarray(dataAt, dataEnd),
      descriptor: Buffer.from(zip.subarray(dataEnd, expectedLocal)),
    });
    at += length;
  }
  if (expectedLocal !== directoryStart || at !== endAt)
    throw new Error("The archive holds bytes outside its entries");
  return { entries, directoryStart };
}

/** An even second within a year of 2024: the same for the same content, else almost surely not. */
function contentTime(crc: number): number {
  return Date.UTC(2024, 0, 1) / 1000 + (crc % 2 ** 24) * 2;
}

/** Sets a header's DOS time and the Unix times in ditto's `UX` extra field, which extraction uses. */
function setEntryTime(dos: Buffer, extra: Buffer, seconds: number): void {
  const date = new Date(seconds * 1000);
  dos.writeUInt16LE(
    (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1),
    0,
  );
  dos.writeUInt16LE(
    ((date.getUTCFullYear() - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate(),
    2,
  );
  for (let at = 0; at + 4 <= extra.length;) {
    const field = extra.subarray(at + 4, at + 4 + extra.readUInt16LE(at + 2));
    if (extra.readUInt16LE(at) === 0x5855 && field.length >= 8) {
      field.writeUInt32LE(seconds, 0);
      field.writeUInt32LE(seconds, 4);
    }
    at += 4 + extra.readUInt16LE(at + 2);
  }
}

/** One standard deflate stream whose pieces do not refer to each other. */
async function deflateInPieces(content: Buffer): Promise<Buffer> {
  const pieces = cutByContent(content);
  return Buffer.concat(
    await Promise.all(
      pieces.map((piece, index) =>
        deflate(piece, {
          level: 9,
          finishFlush: index === pieces.length - 1 ? constants.Z_FINISH : constants.Z_FULL_FLUSH,
        }),
      ),
    ),
  );
}

const minPieceBytes = 16 * 1024;
const maxPieceBytes = 256 * 1024;
/** A cut wherever the hash's top 16 bits are zero: every 64 KiB on average. */
const cutMask = 0xffff_0000;

/** Any fixed table of random numbers works; changing it changes every cut. */
const gear = (() => {
  let state = 0x9e37_79b9;
  return Uint32Array.from({ length: 256 }, () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  });
})();

/** Cuts where the last 32 bytes hash to zero, so an insertion does not move the cuts after it. */
function cutByContent(content: Buffer): Buffer[] {
  const pieces: Buffer[] = [];
  let start = 0;
  do {
    const limit = Math.min(content.length, start + maxPieceBytes);
    let end = Math.min(limit, start + minPieceBytes);
    for (let hash = 0; end < limit;) {
      hash = ((hash << 1) + gear[content[end]!]!) >>> 0;
      end += 1;
      if ((hash & cutMask) === 0) break;
    }
    pieces.push(content.subarray(start, end));
    start = end;
  } while (start < content.length);
  return pieces;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const archive = process.argv[2] ?? "";
  if (archive === "--help" || !path.isAbsolute(archive)) {
    console.log(
      "Usage: pnpm exec tsx scripts/desktop-update-archive.ts /abs/Opensteer.zip\nRewrites the signed app's zip in place so that updating from the previous release downloads less.",
    );
    process.exit(archive === "--help" ? 0 : 1);
  }
  await rewriteUpdateArchive(archive);
}
