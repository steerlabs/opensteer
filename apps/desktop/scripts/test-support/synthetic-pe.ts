import { PE_MACHINE_AMD64 } from "../windows-pe-imports.cjs";

export interface SyntheticPeOptions {
  readonly machine?: number;
  readonly magic?: number;
  readonly imports?: readonly string[];
  readonly delayImports?: readonly string[];
  readonly delayAttributes?: number;
  readonly numberOfRvaAndSizes?: number;
  readonly omitImportTerminator?: boolean;
  readonly omitDelayTerminator?: boolean;
  readonly unterminatedImportName?: boolean;
  readonly overrideImportNameRva?: number;
  readonly overrideImportDirectory?: { readonly rva: number; readonly size: number };
  readonly overrideDelayDirectory?: { readonly rva: number; readonly size: number };
}

/**
 * Build a minimal, spec-valid PE32+ binary carrying optional static import (directory 1) and
 * delay-load import (directory 13) tables in one `.rdata` section, plus targeted corruption hooks
 * for fail-closed parser tests.
 */
export function buildSyntheticPe(options: SyntheticPeOptions = {}): Buffer {
  const machine = options.machine ?? PE_MACHINE_AMD64;
  const magic = options.magic ?? 0x20b;
  const imports = options.imports ?? [];
  const delayImports = options.delayImports ?? [];
  const delayAttributes = options.delayAttributes ?? 1;
  const numberOfRvaAndSizes = options.numberOfRvaAndSizes ?? 16;

  const peOffset = 0x80;
  const coffSize = 20;
  const optionalHeaderSize = 112 + numberOfRvaAndSizes * 8;
  const sectionTableOffset = peOffset + 4 + coffSize + optionalHeaderSize;
  const sectionRawOffset = align(sectionTableOffset + 40, 0x200);
  const sectionRva = 0x1000;

  const chunks: Buffer[] = [];
  let cursor = 0;
  const reserve = (size: number): number => {
    const start = cursor;
    chunks.push(Buffer.alloc(size));
    cursor += size;
    return start;
  };
  const writeString = (value: string, unterminated = false): number => {
    const start = cursor;
    const raw = Buffer.from(value, "latin1");
    const entry = unterminated ? raw : Buffer.concat([raw, Buffer.from([0])]);
    chunks.push(entry);
    cursor += entry.length;
    return sectionRva + start;
  };

  let importDirectory = { rva: 0, size: 0 };
  let delayDirectory = { rva: 0, size: 0 };

  if (imports.length > 0) {
    const descriptorCount = imports.length + (options.omitImportTerminator ? 0 : 1);
    const tableSize = descriptorCount * 20;
    const tableOffset = reserve(tableSize);
    importDirectory = { rva: sectionRva + tableOffset, size: tableSize };
    const nameRvas = imports.map((name, index) =>
      writeString(name, Boolean(options.unterminatedImportName && index === imports.length - 1)),
    );
    const table = chunks[0]!;
    for (let index = 0; index < imports.length; index += 1) {
      const offset = index * 20;
      const nameRva =
        options.overrideImportNameRva !== undefined && index === 0
          ? options.overrideImportNameRva
          : nameRvas[index]!;
      table.writeUInt32LE(nameRva, offset + 12);
      // Real PE import descriptors carry a non-zero IAT RVA (FirstThunk), so zeroing Name alone
      // does not collapse the entry into the all-zero table terminator.
      table.writeUInt32LE(0x2000 + index * 8, offset + 16);
    }
  }

  if (delayImports.length > 0) {
    const descriptorCount = delayImports.length + (options.omitDelayTerminator ? 0 : 1);
    const tableSize = descriptorCount * 32;
    const tableIndex = chunks.length;
    const tableOffset = reserve(tableSize);
    delayDirectory = { rva: sectionRva + tableOffset, size: tableSize };
    const nameRvas = delayImports.map((name) => writeString(name));
    const table = chunks[tableIndex]!;
    for (let index = 0; index < delayImports.length; index += 1) {
      const offset = index * 32;
      table.writeUInt32LE(delayAttributes, offset);
      table.writeUInt32LE(nameRvas[index]!, offset + 4);
    }
  }

  if (options.overrideImportDirectory) importDirectory = options.overrideImportDirectory;
  if (options.overrideDelayDirectory) delayDirectory = options.overrideDelayDirectory;

  const sectionData = Buffer.concat(chunks);
  const rawSize = options.unterminatedImportName
    ? sectionData.length
    : align(Math.max(sectionData.length, 1), 0x200);
  const virtualSize = options.unterminatedImportName
    ? sectionData.length
    : Math.max(sectionData.length, 1);

  const image = Buffer.alloc(sectionRawOffset + rawSize);
  // DOS header
  image.writeUInt16LE(0x5a4d, 0);
  image.writeUInt32LE(peOffset, 0x3c);
  // PE signature + COFF header
  image.writeUInt32LE(0x00004550, peOffset);
  const coffOffset = peOffset + 4;
  image.writeUInt16LE(machine, coffOffset);
  image.writeUInt16LE(1, coffOffset + 2); // NumberOfSections
  image.writeUInt16LE(optionalHeaderSize, coffOffset + 16);
  // Optional header
  const optionalOffset = coffOffset + 20;
  image.writeUInt16LE(magic, optionalOffset);
  image.writeUInt32LE(numberOfRvaAndSizes, optionalOffset + 108);
  if (numberOfRvaAndSizes > 1) {
    image.writeUInt32LE(importDirectory.rva, optionalOffset + 112 + 1 * 8);
    image.writeUInt32LE(importDirectory.size, optionalOffset + 112 + 1 * 8 + 4);
  }
  if (numberOfRvaAndSizes > 13) {
    image.writeUInt32LE(delayDirectory.rva, optionalOffset + 112 + 13 * 8);
    image.writeUInt32LE(delayDirectory.size, optionalOffset + 112 + 13 * 8 + 4);
  }
  // Section header (.rdata)
  image.write(".rdata", sectionTableOffset, "ascii");
  image.writeUInt32LE(virtualSize, sectionTableOffset + 8);
  image.writeUInt32LE(sectionRva, sectionTableOffset + 12);
  image.writeUInt32LE(rawSize, sectionTableOffset + 16);
  image.writeUInt32LE(sectionRawOffset, sectionTableOffset + 20);
  sectionData.copy(image, sectionRawOffset);

  return image;
}

function align(value: number, boundary: number): number {
  return Math.ceil(value / boundary) * boundary;
}
