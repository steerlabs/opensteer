import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { describe, expect, it } from "vitest";
import {
  SealedArchiveError,
  openArchive,
  postgresConnection,
  sealArchive,
  type SealedArchiveHeader,
} from "./index.js";

const key = randomBytes(32);
const header: SealedArchiveHeader = {
  archiveId: "arc_00000000-0000-4000-8000-000000000002",
  deploymentId: "dep_00000000-0000-4000-8000-000000000001",
};
const plaintext = randomBytes(10_000);
const chunkBytes = 1_000;

async function seal(input: Buffer = plaintext, sealKey: Buffer = key): Promise<Buffer> {
  return buffer(Readable.from([input]).pipe(sealArchive(sealKey, header, { chunkBytes })));
}

async function open(sealed: Buffer, openKey: Buffer = key) {
  let seen: SealedArchiveHeader | undefined;
  const opened = await buffer(
    Readable.from([sealed]).pipe(openArchive(openKey, { onHeader: (value) => (seen = value) })),
  );
  return { opened, seen };
}

/** Offsets of each chunk frame after the header. */
function frames(sealed: Buffer): { readonly start: number; readonly end: number }[] {
  let offset = 8 + 1 + 4 + 32;
  for (let field = 0; field < 2; field += 1) offset += 2 + sealed.readUInt16BE(offset);
  const result: { start: number; end: number }[] = [];
  while (offset < sealed.length) {
    const end = offset + 5 + sealed.readUInt32BE(offset + 1) + 16;
    result.push({ start: offset, end });
    offset = end;
  }
  return result;
}

describe("sealing", () => {
  it("round-trips and exposes the authenticated header", async () => {
    const sealed = await seal();
    expect(sealed.includes(plaintext.subarray(0, 64))).toBe(false);
    const { opened, seen } = await open(sealed);
    expect(opened.equals(plaintext)).toBe(true);
    expect(seen).toEqual(header);
    expect(frames(sealed)).toHaveLength(10);
  });

  it("round-trips an empty archive", async () => {
    const { opened } = await open(await seal(Buffer.alloc(0)));
    expect(opened.length).toBe(0);
  });

  it("seals the same plaintext differently each time", async () => {
    expect((await seal()).equals(await seal())).toBe(false);
  });

  it("refuses a wrong key", async () => {
    await expect(open(await seal(), randomBytes(32))).rejects.toThrow(SealedArchiveError);
  });

  it("refuses a flipped ciphertext bit", async () => {
    const sealed = await seal();
    const [, second] = frames(sealed);
    sealed[second!.start + 10]! ^= 1;
    await expect(open(sealed)).rejects.toThrow(SealedArchiveError);
  });

  it("refuses a changed header", async () => {
    const sealed = await seal();
    // The last byte of the deploymentId.
    const firstFrame = frames(sealed)[0]!.start;
    sealed[firstFrame - 1]! ^= 1;
    await expect(open(sealed)).rejects.toThrow(SealedArchiveError);
  });

  it("refuses truncation at a chunk boundary", async () => {
    const sealed = await seal();
    const all = frames(sealed);
    await expect(open(sealed.subarray(0, all.at(-2)!.end))).rejects.toThrow(/cut short/u);
  });

  it("refuses truncation inside a chunk", async () => {
    const sealed = await seal();
    await expect(open(sealed.subarray(0, sealed.length - 3))).rejects.toThrow(/cut short/u);
  });

  it("refuses reordered chunks", async () => {
    const sealed = await seal();
    const [first, second] = frames(sealed);
    const swapped = Buffer.concat([
      sealed.subarray(0, first!.start),
      sealed.subarray(second!.start, second!.end),
      sealed.subarray(first!.start, first!.end),
      sealed.subarray(second!.end),
    ]);
    await expect(open(swapped)).rejects.toThrow(SealedArchiveError);
  });

  it("refuses a dropped middle chunk", async () => {
    const sealed = await seal();
    const [, second] = frames(sealed);
    const dropped = Buffer.concat([
      sealed.subarray(0, second!.start),
      sealed.subarray(second!.end),
    ]);
    await expect(open(dropped)).rejects.toThrow(SealedArchiveError);
  });

  it("refuses a chunk spliced from another archive under the same key", async () => {
    const one = await seal();
    const other = await seal();
    const [, second] = frames(one);
    const [, otherSecond] = frames(other);
    const spliced = Buffer.concat([
      one.subarray(0, second!.start),
      other.subarray(otherSecond!.start, otherSecond!.end),
      one.subarray(second!.end),
    ]);
    await expect(open(spliced)).rejects.toThrow(SealedArchiveError);
  });

  it("refuses data after the final chunk", async () => {
    const sealed = await seal();
    const last = frames(sealed).at(-1)!;
    const extended = Buffer.concat([sealed, sealed.subarray(last.start, last.end)]);
    await expect(open(extended)).rejects.toThrow(SealedArchiveError);
  });
});

describe("postgresConnection", () => {
  it("reads a TCP address with its password decoded", () => {
    expect(postgresConnection("postgres://open%40steer:p%2Fw@127.0.0.1:5433/home")).toEqual({
      host: "127.0.0.1",
      port: 5433,
      user: "open@steer",
      password: "p/w",
      database: "home",
    });
  });

  it("reads a Unix socket address", () => {
    expect(
      postgresConnection("postgresql://opensteer@/opensteer?host=/var/run/postgresql"),
    ).toMatchObject({ host: "/var/run/postgresql", database: "opensteer", user: "opensteer" });
  });
});
