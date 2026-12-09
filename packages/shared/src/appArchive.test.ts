import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  AppArchiveError,
  appArchiveSha256,
  createAppArchive,
  extractAppArchive,
  shouldExcludeHostedAppPath,
} from "./appArchive.js";

describe("appArchive", () => {
  it("round-trips regular files deterministically and preserves executable bits", () => {
    const first = createAppArchive([
      { path: "scripts/run.sh", content: Buffer.from("#!/bin/sh\necho hi\n"), mode: 0o755 },
      { path: "server.py", content: Buffer.from("print('hello')\n"), mode: 0o644 },
      { path: "data/seed.json", content: Buffer.from('{"ok":true}\n') },
    ]);
    const second = createAppArchive([
      { path: "data/seed.json", content: Buffer.from('{"ok":true}\n') },
      { path: "server.py", content: Buffer.from("print('hello')\n") },
      { path: "scripts/run.sh", content: Buffer.from("#!/bin/sh\necho hi\n"), mode: 0o711 },
    ]);

    expect(first.sha256).toBe(second.sha256);
    expect(first.fileCount).toBe(3);

    const extracted = extractAppArchive(first.archive);
    expect(extracted.map((entry) => entry.path)).toEqual([
      "data/seed.json",
      "scripts/run.sh",
      "server.py",
    ]);
    expect(extracted[1]?.mode).toBe(0o755);
    expect(extracted[2]?.mode).toBe(0o644);
    expect(Buffer.from(extracted[2]!.content).toString("utf8")).toBe("print('hello')\n");
  });

  it("supports long paths split across ustar prefix and name", () => {
    const longPath = `${"nested-dir/".repeat(12)}deeply-named-module-file.py`;
    expect(longPath.length).toBeGreaterThan(100);
    const created = createAppArchive([{ path: longPath, content: Buffer.from("ok") }]);
    const extracted = extractAppArchive(created.archive);
    expect(extracted).toHaveLength(1);
    expect(extracted[0]?.path).toBe(longPath);
  });

  it("excludes local artifacts and secret env files while keeping env templates", () => {
    expect(shouldExcludeHostedAppPath(".env")).toBe(true);
    expect(shouldExcludeHostedAppPath("config/.env.local")).toBe(true);
    expect(shouldExcludeHostedAppPath(".env.production")).toBe(true);
    expect(shouldExcludeHostedAppPath(".env.example")).toBe(false);
    expect(shouldExcludeHostedAppPath(".env.template")).toBe(false);
    expect(shouldExcludeHostedAppPath("node_modules/foo/index.js")).toBe(true);
    expect(shouldExcludeHostedAppPath(".venv/bin/python")).toBe(true);
    expect(shouldExcludeHostedAppPath("pkg/__pycache__/mod.pyc")).toBe(true);
    expect(shouldExcludeHostedAppPath(".git/HEAD")).toBe(true);
    expect(shouldExcludeHostedAppPath(".next/cache/webpack/foo")).toBe(true);
    expect(shouldExcludeHostedAppPath(".next/static/chunk.js")).toBe(false);
    expect(shouldExcludeHostedAppPath("data/state.db")).toBe(false);
  });

  it("rejects traversal, secret .env files, symlinks, and oversized payloads", () => {
    expect(() =>
      createAppArchive([{ path: "../escape.txt", content: Buffer.from("nope") }]),
    ).toThrow(AppArchiveError);

    expect(() =>
      createAppArchive([{ path: ".env.local", content: Buffer.from("SECRET=1") }]),
    ).toThrow(AppArchiveError);

    expect(() =>
      createAppArchive([{ path: "big.bin", content: Buffer.alloc(2048, 1) }], {
        maxUnpackedBytes: 1024,
      }),
    ).toThrow(AppArchiveError);

    // Forge a symlink tar entry and verify extract rejects it.
    const symlinkHeader = Buffer.alloc(512, 0);
    symlinkHeader.write("link.txt", 0, 100, "utf8");
    symlinkHeader.write("0000777\0", 100, 8, "ascii");
    symlinkHeader.write("0000000\0", 108, 8, "ascii");
    symlinkHeader.write("0000000\0", 116, 8, "ascii");
    symlinkHeader.write("00000000000\0", 124, 12, "ascii");
    symlinkHeader.write("00000000000\0", 136, 12, "ascii");
    symlinkHeader.fill(0x20, 148, 156);
    symlinkHeader[156] = 0x32; // '2' = symlink
    symlinkHeader.write("/etc/passwd", 157, 100, "utf8");
    symlinkHeader.write("ustar\0", 257, 6, "ascii");
    symlinkHeader.write("00", 263, 2, "ascii");
    let checksum = 0;
    for (let index = 0; index < 512; index += 1) checksum += symlinkHeader[index]!;
    symlinkHeader.write(checksum.toString(8).padStart(6, "0"), 148, 6, "ascii");
    symlinkHeader[154] = 0;
    symlinkHeader[155] = 0x20;
    const forgedArchive = gzipSync(Buffer.concat([symlinkHeader, Buffer.alloc(1024, 0)]));

    expect(() => extractAppArchive(forgedArchive)).toThrow(/Unsupported tar entry type/u);
  });

  it("reads back the digest an archive was created with, and no other", () => {
    const created = createAppArchive([{ path: "index.html", content: Buffer.from("One") }]);
    expect(appArchiveSha256(created.archive)).toBe(created.sha256);
    const other = createAppArchive([{ path: "index.html", content: Buffer.from("Two") }]);
    expect(appArchiveSha256(other.archive)).not.toBe(created.sha256);
    expect(() => appArchiveSha256(Buffer.from("not gzip"))).toThrow(AppArchiveError);
  });

  it("extracts against an expected digest from the one inflate, refusing any other archive", () => {
    const created = createAppArchive([{ path: "index.html", content: Buffer.from("One") }]);
    expect(
      extractAppArchive(created.archive, { expectedSha256: created.sha256 }).map(
        (entry) => entry.path,
      ),
    ).toEqual(["index.html"]);
    const other = createAppArchive([{ path: "index.html", content: Buffer.from("Two") }]);
    let refusal: unknown;
    try {
      extractAppArchive(other.archive, { expectedSha256: created.sha256 });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(AppArchiveError);
    expect((refusal as AppArchiveError).code).toBe("digest_mismatch");
  });
});
