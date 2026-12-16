const { lstatSync, readFileSync } = require("node:fs");

const PE_MACHINE_AMD64 = 0x8664;
const PE_MACHINE_ARM64 = 0xaa64;
const PE32_PLUS_MAGIC = 0x20b;
const MAX_SECTION_COUNT = 1024;
const MAX_DATA_DIRECTORIES = 64;
const MAX_IMPORT_DESCRIPTORS = 4096;
const MAX_DLL_NAME_LENGTH = 255;

/**
 * Parse a PE32+ image's static (directory 1) and delay-load (directory 13) DLL imports from raw
 * bytes, failing closed on 32-bit PE32 images, wrong machine types, non-RVA delay-load tables,
 * out-of-section RVAs, truncated descriptor tables, or malformed DLL names.
 */
function parsePeImports(bytes, options = {}) {
  const buffer = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const label = options.file ?? "PE image";

  if (buffer.length < 0x40 || buffer.readUInt16LE(0) !== 0x5a4d)
    throw new Error(`${label} is not a valid PE file (missing MZ header).`);

  const peOffset = buffer.readUInt32LE(0x3c);
  if (peOffset < 0x40 || peOffset + 24 > buffer.length)
    throw new Error(`${label} has an invalid PE header offset.`);
  if (buffer.readUInt32LE(peOffset) !== 0x00004550)
    throw new Error(`${label} is not a valid PE file (missing PE signature).`);

  const coffOffset = peOffset + 4;
  const machine = buffer.readUInt16LE(coffOffset);
  const sectionCount = buffer.readUInt16LE(coffOffset + 2);
  const optionalHeaderSize = buffer.readUInt16LE(coffOffset + 16);

  if (options.expectedMachine !== undefined) {
    if (machine !== options.expectedMachine)
      throw new Error(
        `${label} has PE machine 0x${machine.toString(16)}, expected 0x${options.expectedMachine.toString(16)}.`,
      );
  } else if (machine !== PE_MACHINE_AMD64 && machine !== PE_MACHINE_ARM64) {
    throw new Error(`${label} has unsupported PE machine 0x${machine.toString(16)}.`);
  }

  const optionalOffset = coffOffset + 20;
  if (optionalHeaderSize < 112 || optionalOffset + optionalHeaderSize > buffer.length)
    throw new Error(`${label} has a truncated PE optional header.`);
  if (sectionCount < 1 || sectionCount > MAX_SECTION_COUNT)
    throw new Error(`${label} has an invalid PE section count (${sectionCount}).`);

  const magic = buffer.readUInt16LE(optionalOffset);
  if (magic !== PE32_PLUS_MAGIC)
    throw new Error(`${label} is not a 64-bit PE32+ image (magic 0x${magic.toString(16)}).`);

  const numberOfRvaAndSizes = buffer.readUInt32LE(optionalOffset + 108);
  if (
    numberOfRvaAndSizes > MAX_DATA_DIRECTORIES ||
    112 + numberOfRvaAndSizes * 8 > optionalHeaderSize
  )
    throw new Error(`${label} has an invalid PE data directory count (${numberOfRvaAndSizes}).`);

  const sectionsOffset = optionalOffset + optionalHeaderSize;
  if (sectionsOffset + sectionCount * 40 > buffer.length)
    throw new Error(`${label} has a truncated PE section table.`);

  const sections = [];
  for (let index = 0; index < sectionCount; index += 1) {
    const entry = sectionsOffset + index * 40;
    const virtualSize = buffer.readUInt32LE(entry + 8);
    const virtualAddress = buffer.readUInt32LE(entry + 12);
    const sizeOfRawData = buffer.readUInt32LE(entry + 16);
    const pointerToRawData = buffer.readUInt32LE(entry + 20);
    if (sizeOfRawData > 0 && pointerToRawData + sizeOfRawData > buffer.length)
      throw new Error(`${label} has section ${index} extending past the end of the file.`);
    const rawLimit = virtualSize > 0 ? Math.min(sizeOfRawData, virtualSize) : sizeOfRawData;
    sections.push({ virtualAddress, pointerToRawData, rawLimit });
  }

  function rvaToRaw(rva, neededBytes) {
    for (const section of sections) {
      if (rva < section.virtualAddress) continue;
      const delta = rva - section.virtualAddress;
      if (delta + neededBytes <= section.rawLimit) {
        const offset = section.pointerToRawData + delta;
        const sectionEnd = section.pointerToRawData + section.rawLimit;
        if (offset + neededBytes <= buffer.length) return { offset, sectionEnd };
      }
    }
    throw new Error(`${label} has an out-of-section RVA 0x${rva.toString(16)}.`);
  }

  function readDllName(nameRva, kind) {
    if (nameRva === 0)
      throw new Error(`${label} has a ${kind} descriptor with a zero DLL name RVA.`);
    const { offset, sectionEnd } = rvaToRaw(nameRva, 1);
    const limit = Math.min(sectionEnd, offset + MAX_DLL_NAME_LENGTH + 1);
    let end = offset;
    while (end < limit && buffer[end] !== 0) end += 1;
    if (end >= limit || end === offset)
      throw new Error(
        `${label} has an invalid or unterminated ${kind} DLL name at RVA 0x${nameRva.toString(16)}.`,
      );
    for (let cursor = offset; cursor < end; cursor += 1) {
      const byte = buffer[cursor];
      if (byte < 0x20 || byte > 0x7e || byte === 0x2f || byte === 0x5c)
        throw new Error(
          `${label} has an invalid ${kind} DLL name at RVA 0x${nameRva.toString(16)}.`,
        );
    }
    const name = buffer.subarray(offset, end).toString("ascii").toLowerCase();
    if (name.trim() !== name || name === "." || name === "..")
      throw new Error(`${label} has an invalid ${kind} DLL name (${name}).`);
    return name;
  }

  function dataDirectory(index) {
    if (index >= numberOfRvaAndSizes) return { rva: 0, size: 0 };
    const entry = optionalOffset + 112 + index * 8;
    const rva = buffer.readUInt32LE(entry);
    const size = buffer.readUInt32LE(entry + 4);
    if ((rva === 0) !== (size === 0))
      throw new Error(`${label} has a malformed PE data directory ${index}.`);
    return { rva, size };
  }

  function isZeroDescriptor(offset, size) {
    for (let cursor = 0; cursor < size; cursor += 4)
      if (buffer.readUInt32LE(offset + cursor) !== 0) return false;
    return true;
  }

  function readDescriptorTable(directory, descriptorSize, kind, readEntry) {
    if (directory.rva === 0) return [];
    if (directory.size < descriptorSize)
      throw new Error(`${label} has a truncated ${kind} directory.`);
    const seen = new Set();
    const names = [];
    for (let index = 0; index < MAX_IMPORT_DESCRIPTORS; index += 1) {
      const byteOffset = index * descriptorSize;
      if (byteOffset + descriptorSize > directory.size)
        throw new Error(`${label} has an unterminated or truncated ${kind} descriptor table.`);
      const { offset } = rvaToRaw(directory.rva + byteOffset, descriptorSize);
      if (isZeroDescriptor(offset, descriptorSize)) return names;
      const dllName = readEntry(offset);
      if (!seen.has(dllName)) {
        seen.add(dllName);
        names.push(dllName);
      }
    }
    throw new Error(
      `${label} exceeds the ${MAX_IMPORT_DESCRIPTORS}-entry ${kind} descriptor limit.`,
    );
  }

  const imports = readDescriptorTable(dataDirectory(1), 20, "import", (offset) =>
    readDllName(buffer.readUInt32LE(offset + 12), "import"),
  );
  const delayImports = readDescriptorTable(dataDirectory(13), 32, "delay-load import", (offset) => {
    const attributes = buffer.readUInt32LE(offset);
    if ((attributes & 1) === 0)
      throw new Error(
        `${label} uses unsupported non-RVA delay-load attributes (0x${attributes.toString(16)}).`,
      );
    return readDllName(buffer.readUInt32LE(offset + 4), "delay-load import");
  });

  return { machine, imports, delayImports };
}

/** Read and parse a PE32+ file's static and delay-load imports, refusing symbolic links. */
function readPeImports(filePath, options = {}) {
  const metadata = lstatSync(filePath);
  if (!metadata.isFile() || metadata.isSymbolicLink())
    throw new Error(`${filePath} must be a real regular PE file.`);
  return parsePeImports(readFileSync(filePath), { ...options, file: filePath });
}

module.exports = {
  PE_MACHINE_AMD64,
  PE_MACHINE_ARM64,
  parsePeImports,
  readPeImports,
};
