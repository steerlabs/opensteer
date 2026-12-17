import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PE_MACHINE_AMD64,
  PE_MACHINE_ARM64,
  parsePeImports,
  readPeImports,
} from "./windows-pe-imports.cjs";
import { buildSyntheticPe } from "./test-support/synthetic-pe.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

describe("Windows PE32+ import parser", () => {
  it("parses static imports, delay-load imports, both, and data-only DLLs with case normalization", () => {
    expect(
      parsePeImports(
        buildSyntheticPe({
          imports: ["KERNEL32.dll", "LibPQ.DLL", "kernel32.DLL", "VCRUNTIME140.dll"],
        }),
        { expectedMachine: PE_MACHINE_AMD64 },
      ),
    ).toEqual({
      machine: PE_MACHINE_AMD64,
      imports: ["kernel32.dll", "libpq.dll", "vcruntime140.dll"],
      delayImports: [],
    });

    expect(
      parsePeImports(
        buildSyntheticPe({
          delayImports: ["Secur32.dll", "BCRYPT.DLL", "secur32.DLL"],
        }),
        { expectedMachine: PE_MACHINE_AMD64 },
      ),
    ).toEqual({
      machine: PE_MACHINE_AMD64,
      imports: [],
      delayImports: ["secur32.dll", "bcrypt.dll"],
    });

    expect(
      parsePeImports(
        buildSyntheticPe({
          imports: ["KERNEL32.dll", "libintl-9.dll"],
          delayImports: ["WS2_32.dll"],
        }),
        { expectedMachine: PE_MACHINE_AMD64 },
      ),
    ).toEqual({
      machine: PE_MACHINE_AMD64,
      imports: ["kernel32.dll", "libintl-9.dll"],
      delayImports: ["ws2_32.dll"],
    });

    // Data-only resource DLLs like icudt77.dll have no import directories at all.
    expect(parsePeImports(buildSyntheticPe(), { expectedMachine: PE_MACHINE_AMD64 })).toEqual({
      machine: PE_MACHINE_AMD64,
      imports: [],
      delayImports: [],
    });

    // Optional headers with fewer than 14 data directories simply have no delay-load table.
    expect(
      parsePeImports(buildSyntheticPe({ imports: ["KERNEL32.dll"], numberOfRvaAndSizes: 2 }), {
        expectedMachine: PE_MACHINE_AMD64,
      }),
    ).toEqual({
      machine: PE_MACHINE_AMD64,
      imports: ["kernel32.dll"],
      delayImports: [],
    });
  });

  it("rejects non-PE bytes, PE32 images, and mismatched machine types", () => {
    expect(() => parsePeImports(Buffer.from("not a pe"))).toThrow(/missing MZ header/u);
    expect(() => parsePeImports(buildSyntheticPe({ magic: 0x10b }))).toThrow(
      /not a 64-bit PE32\+ image/u,
    );
    expect(() => parsePeImports(buildSyntheticPe({ machine: 0x14c }))).toThrow(
      /unsupported PE machine 0x14c/u,
    );
    expect(() =>
      parsePeImports(buildSyntheticPe({ machine: PE_MACHINE_ARM64 }), {
        expectedMachine: PE_MACHINE_AMD64,
      }),
    ).toThrow(/PE machine 0xaa64, expected 0x8664/u);
  });

  it("rejects non-RVA delay-load attributes, out-of-section RVAs, truncated tables, and malformed names", () => {
    expect(() =>
      parsePeImports(buildSyntheticPe({ delayImports: ["kernel32.dll"], delayAttributes: 0 })),
    ).toThrow(/non-RVA delay-load attributes/u);

    expect(() =>
      parsePeImports(buildSyntheticPe({ imports: ["kernel32.dll"], omitImportTerminator: true })),
    ).toThrow(/unterminated or truncated import descriptor table/u);

    expect(() =>
      parsePeImports(
        buildSyntheticPe({ delayImports: ["kernel32.dll"], omitDelayTerminator: true }),
      ),
    ).toThrow(/unterminated or truncated delay-load import descriptor table/u);

    expect(() =>
      parsePeImports(
        buildSyntheticPe({ imports: ["kernel32.dll"], overrideImportNameRva: 0x9999_0000 }),
      ),
    ).toThrow(/out-of-section RVA/u);

    expect(() =>
      parsePeImports(buildSyntheticPe({ imports: ["kernel32.dll"], overrideImportNameRva: 0 })),
    ).toThrow(/zero DLL name RVA/u);

    expect(() =>
      parsePeImports(buildSyntheticPe({ overrideImportDirectory: { rva: 0x9999_0000, size: 40 } })),
    ).toThrow(/out-of-section RVA/u);

    expect(() =>
      parsePeImports(buildSyntheticPe({ overrideImportDirectory: { rva: 0x1000, size: 0 } })),
    ).toThrow(/malformed PE data directory 1/u);

    expect(() =>
      parsePeImports(buildSyntheticPe({ overrideDelayDirectory: { rva: 0, size: 32 } })),
    ).toThrow(/malformed PE data directory 13/u);

    expect(() =>
      parsePeImports(buildSyntheticPe({ imports: ["kernel32.dll"], unterminatedImportName: true })),
    ).toThrow(/invalid or unterminated import DLL name/u);

    expect(() => parsePeImports(buildSyntheticPe({ imports: ["../evil.dll"] }))).toThrow(
      /invalid import DLL name/u,
    );
    expect(() => parsePeImports(buildSyntheticPe({ imports: ["sub\\evil.dll"] }))).toThrow(
      /invalid import DLL name/u,
    );
    expect(() => parsePeImports(buildSyntheticPe({ imports: [`${"a".repeat(256)}.dll`] }))).toThrow(
      /invalid or unterminated import DLL name/u,
    );
    expect(() => parsePeImports(buildSyntheticPe({ imports: [""] }))).toThrow(
      /invalid or unterminated import DLL name/u,
    );

    // Bad e_lfanew header offset (too small and past EOF).
    const badPeOffset = buildSyntheticPe({ imports: ["kernel32.dll"] });
    badPeOffset.writeUInt32LE(0x20, 0x3c);
    expect(() => parsePeImports(badPeOffset)).toThrow(/invalid PE header offset/u);
    badPeOffset.writeUInt32LE(badPeOffset.length, 0x3c);
    expect(() => parsePeImports(badPeOffset)).toThrow(/invalid PE header offset/u);

    // Section extending past EOF.
    const truncatedSection = buildSyntheticPe({ imports: ["kernel32.dll"] });
    const peOffset = truncatedSection.readUInt32LE(0x3c);
    const optSize = truncatedSection.readUInt16LE(peOffset + 4 + 16);
    const sectionOffset = peOffset + 24 + optSize;
    truncatedSection.writeUInt32LE(truncatedSection.length + 0x200, sectionOffset + 16);
    expect(() => parsePeImports(truncatedSection)).toThrow(/extending past the end of the file/u);

    // VirtualSize smaller than SizeOfRawData still parses valid imports inside VirtualSize,
    // and rejects RVAs that fall only in raw padding beyond VirtualSize.
    const padded = buildSyntheticPe({ imports: ["kernel32.dll"] });
    const paddedSection = peOffset + 24 + optSize;
    expect(padded.readUInt32LE(paddedSection + 8)).toBeLessThan(
      padded.readUInt32LE(paddedSection + 16),
    );
    expect(parsePeImports(padded).imports).toEqual(["kernel32.dll"]);
    const shrunk = Buffer.from(padded);
    shrunk.writeUInt32LE(20, paddedSection + 8);
    expect(() => parsePeImports(shrunk)).toThrow(/out-of-section RVA/u);
  });

  it("resolves DLL names stored in a different PE section from the import descriptors", () => {
    // Two sections: .idata (RVA 0x1000) holds the descriptor table; .rdata (RVA 0x2000) holds the DLL name.
    const peOffset = 0x80;
    const optSize = 112 + 16 * 8;
    const sectionsOffset = peOffset + 24 + optSize;
    const idataRaw = 0x400;
    const rdataRaw = 0x600;
    const image = Buffer.alloc(0x800);
    image.writeUInt16LE(0x5a4d, 0);
    image.writeUInt32LE(peOffset, 0x3c);
    image.writeUInt32LE(0x00004550, peOffset);
    image.writeUInt16LE(PE_MACHINE_AMD64, peOffset + 4);
    image.writeUInt16LE(2, peOffset + 6);
    image.writeUInt16LE(optSize, peOffset + 20);
    const optOffset = peOffset + 24;
    image.writeUInt16LE(0x20b, optOffset);
    image.writeUInt32LE(16, optOffset + 108);
    image.writeUInt32LE(0x1000, optOffset + 112 + 8); // Import dir RVA -> .idata
    image.writeUInt32LE(40, optOffset + 112 + 12); // 1 descriptor + terminator
    // Section 0: .idata
    image.write(".idata", sectionsOffset, "ascii");
    image.writeUInt32LE(40, sectionsOffset + 8);
    image.writeUInt32LE(0x1000, sectionsOffset + 12);
    image.writeUInt32LE(0x200, sectionsOffset + 16);
    image.writeUInt32LE(idataRaw, sectionsOffset + 20);
    // Section 1: .rdata
    image.write(".rdata", sectionsOffset + 40, "ascii");
    image.writeUInt32LE(32, sectionsOffset + 48);
    image.writeUInt32LE(0x2000, sectionsOffset + 52);
    image.writeUInt32LE(0x200, sectionsOffset + 56);
    image.writeUInt32LE(rdataRaw, sectionsOffset + 60);
    // Descriptor points to DLL name in .rdata (RVA 0x2000)
    image.writeUInt32LE(0x2000, idataRaw + 12);
    image.writeUInt32LE(0x1028, idataRaw + 16);
    image.write("Secur32.dll\0", rdataRaw, "ascii");

    expect(parsePeImports(image, { expectedMachine: PE_MACHINE_AMD64 })).toEqual({
      machine: PE_MACHINE_AMD64,
      imports: ["secur32.dll"],
      delayImports: [],
    });
  });

  it("reads real PE files from disk and refuses symbolic links", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "opensteer-pe-imports-"));
    roots.push(root);
    const file = path.join(root, "postgres.exe");
    await writeFile(file, buildSyntheticPe({ imports: ["libpq.dll", "KERNEL32.dll"] }));
    expect(readPeImports(file, { expectedMachine: PE_MACHINE_AMD64 })).toEqual({
      machine: PE_MACHINE_AMD64,
      imports: ["libpq.dll", "kernel32.dll"],
      delayImports: [],
    });
    const link = path.join(root, "link.exe");
    await symlink(file, link);
    expect(() => readPeImports(link)).toThrow(/real regular PE file/u);
  });
});
