import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";

export const hostedAppMaxArchiveBytes = 50 * 1_024 * 1_024;
export const hostedAppMaxUnpackedBytes = 200 * 1_024 * 1_024;
export const hostedAppMaxFileCount = 5_000;
export const hostedAppMaxPathBytes = 255;

const tarBlockBytes = 512;
const tarNameBytes = 100;
const tarPrefixBytes = 155;

const excludedDirectorySegments = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".turbo",
  ".parcel-cache",
  ".cache",
]);

const excludedFileNames = new Set([".DS_Store", "Thumbs.db"]);

const allowedEnvTemplates = new Set([".env.example", ".env.sample", ".env.template"]);

export interface AppArchiveEntry {
  readonly path: string;
  readonly content: Uint8Array;
  readonly mode?: number;
}

export interface CreateAppArchiveOptions {
  readonly maxArchiveBytes?: number;
  readonly maxUnpackedBytes?: number;
  readonly maxFileCount?: number;
}

export interface CreatedAppArchive {
  readonly archive: Buffer;
  readonly sha256: string;
  readonly fileCount: number;
  readonly unpackedBytes: number;
}

export interface ExtractAppArchiveOptions {
  readonly maxArchiveBytes?: number;
  readonly maxUnpackedBytes?: number;
  readonly maxFileCount?: number;
  /** Refuses an archive whose `appArchiveSha256` is not this, from the same single inflate. */
  readonly expectedSha256?: string;
}

export class AppArchiveError extends Error {
  readonly code:
    | "archive_too_large"
    | "unpacked_too_large"
    | "too_many_files"
    | "invalid_path"
    | "unsupported_entry"
    | "corrupt_archive"
    | "secret_file_rejected"
    | "digest_mismatch";

  constructor(code: AppArchiveError["code"], message: string) {
    super(message);
    this.name = "AppArchiveError";
    this.code = code;
  }
}

export function isSecretEnvFileName(basename: string): boolean {
  const lower = basename.toLowerCase();
  if (allowedEnvTemplates.has(lower)) return false;
  return lower === ".env" || lower.startsWith(".env.");
}

/**
 * Returns whether a normalized POSIX relative path inside an app folder should
 * be excluded from hosted source snapshots by default.
 */
export function shouldExcludeHostedAppPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/^\.\//u, "");
  if (!normalized) return true;
  const segments = normalized.split("/");
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (excludedDirectorySegments.has(segment)) return true;
    if (segment === ".next" && segments[index + 1] === "cache") return true;
  }
  const basename = segments[segments.length - 1]!;
  if (excludedFileNames.has(basename)) return true;
  if (isSecretEnvFileName(basename)) return true;
  return false;
}

export function normalizeArchivePath(rawPath: string): string {
  if (!rawPath || rawPath.includes("\0") || rawPath.includes("\\")) {
    throw new AppArchiveError("invalid_path", `Invalid archive path: ${rawPath}`);
  }
  let stripped = rawPath;
  while (stripped.startsWith("./")) {
    stripped = stripped.slice(2);
  }
  if (!stripped || stripped.startsWith("/") || stripped.endsWith("/")) {
    throw new AppArchiveError("invalid_path", `Invalid archive path: ${rawPath}`);
  }
  const segments = stripped.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      throw new AppArchiveError("invalid_path", `Archive path escapes root: ${rawPath}`);
    }
  }
  const normalized = segments.join("/");
  if (Buffer.byteLength(normalized, "utf8") > hostedAppMaxPathBytes) {
    throw new AppArchiveError(
      "invalid_path",
      `Archive path exceeds ${hostedAppMaxPathBytes} bytes`,
    );
  }
  return normalized;
}

function splitUstarPath(normalizedPath: string): { name: string; prefix: string } {
  const pathBytes = Buffer.byteLength(normalizedPath, "utf8");
  if (pathBytes <= tarNameBytes) {
    return { name: normalizedPath, prefix: "" };
  }
  const slashIndex = normalizedPath.lastIndexOf("/");
  if (slashIndex > 0) {
    let splitAt = slashIndex;
    while (splitAt > 0) {
      const prefix = normalizedPath.slice(0, splitAt);
      const name = normalizedPath.slice(splitAt + 1);
      if (
        Buffer.byteLength(prefix, "utf8") <= tarPrefixBytes &&
        Buffer.byteLength(name, "utf8") <= tarNameBytes
      ) {
        return { name, prefix };
      }
      splitAt = normalizedPath.lastIndexOf("/", splitAt - 1);
    }
  }
  throw new AppArchiveError(
    "invalid_path",
    `Archive path cannot fit ustar header: ${normalizedPath}`,
  );
}

function writeOctal(target: Buffer, offset: number, length: number, value: number): void {
  const encoded = value.toString(8).padStart(length - 1, "0");
  if (encoded.length > length - 1) {
    throw new AppArchiveError("unpacked_too_large", `Tar numeric field overflow: ${value}`);
  }
  target.write(encoded, offset, length - 1, "ascii");
  target[offset + length - 1] = 0;
}

function createUstarHeader(entryPath: string, size: number, mode: number): Buffer {
  const { name, prefix } = splitUstarPath(entryPath);
  const header = Buffer.alloc(tarBlockBytes, 0);
  header.write(name, 0, tarNameBytes, "utf8");
  writeOctal(header, 100, 8, mode & 0o777);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  // Checksum placeholder is 8 spaces during calculation.
  header.fill(0x20, 148, 156);
  // Typeflag '0' = regular file.
  header[156] = 0x30;
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  if (prefix) {
    header.write(prefix, 345, tarPrefixBytes, "utf8");
  }
  let checksum = 0;
  for (let index = 0; index < tarBlockBytes; index += 1) {
    checksum += header[index]!;
  }
  const checksumOctal = checksum.toString(8).padStart(6, "0");
  header.write(checksumOctal, 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function readAsciiString(buf: Buffer, offset: number, length: number): string {
  let end = offset;
  const max = offset + length;
  while (end < max && buf[end] !== 0) {
    end += 1;
  }
  return buf.subarray(offset, end).toString("utf8");
}

function readOctal(buf: Buffer, offset: number, length: number): number {
  const raw = readAsciiString(buf, offset, length).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/u.test(raw)) {
    throw new AppArchiveError("corrupt_archive", `Invalid tar octal field: ${raw}`);
  }
  return Number.parseInt(raw, 8);
}

function isZeroBlock(buf: Buffer, offset: number): boolean {
  for (let index = 0; index < tarBlockBytes; index += 1) {
    if (buf[offset + index] !== 0) return false;
  }
  return true;
}

function verifyHeaderChecksum(buf: Buffer, offset: number): void {
  const expected = readOctal(buf, offset + 148, 8);
  let actual = 0;
  for (let index = 0; index < tarBlockBytes; index += 1) {
    actual += index >= 148 && index < 156 ? 0x20 : buf[offset + index]!;
  }
  if (actual !== expected) {
    throw new AppArchiveError("corrupt_archive", "Tar header checksum mismatch");
  }
}

/**
 * Builds a deterministic POSIX ustar `.tar.gz` buffer from regular file entries.
 */
export function createAppArchive(
  entries: readonly AppArchiveEntry[],
  options: CreateAppArchiveOptions = {},
): CreatedAppArchive {
  const maxArchiveBytes = options.maxArchiveBytes ?? hostedAppMaxArchiveBytes;
  const maxUnpackedBytes = options.maxUnpackedBytes ?? hostedAppMaxUnpackedBytes;
  const maxFileCount = options.maxFileCount ?? hostedAppMaxFileCount;

  if (entries.length > maxFileCount) {
    throw new AppArchiveError(
      "too_many_files",
      `App snapshot exceeds ${maxFileCount} files (${entries.length})`,
    );
  }

  const normalizedEntries = entries.map((entry) => {
    const normalizedPath = normalizeArchivePath(entry.path);
    const basename = normalizedPath.slice(normalizedPath.lastIndexOf("/") + 1);
    if (isSecretEnvFileName(basename)) {
      throw new AppArchiveError(
        "secret_file_rejected",
        `Refusing to package local secret file ${normalizedPath}`,
      );
    }
    const mode = entry.mode !== undefined && (entry.mode & 0o111) !== 0 ? 0o755 : 0o644;
    return {
      path: normalizedPath,
      content: Buffer.from(entry.content),
      mode,
    };
  });

  normalizedEntries.sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );

  const seenPaths = new Set<string>();
  const chunks: Buffer[] = [];
  let unpackedBytes = 0;

  for (const entry of normalizedEntries) {
    if (seenPaths.has(entry.path)) {
      throw new AppArchiveError("invalid_path", `Duplicate archive path: ${entry.path}`);
    }
    seenPaths.add(entry.path);
    unpackedBytes += entry.content.byteLength;
    if (unpackedBytes > maxUnpackedBytes) {
      throw new AppArchiveError(
        "unpacked_too_large",
        `App snapshot exceeds ${Math.round(maxUnpackedBytes / (1_024 * 1_024))} MiB unpacked limit`,
      );
    }
    chunks.push(createUstarHeader(entry.path, entry.content.byteLength, entry.mode));
    if (entry.content.byteLength > 0) {
      chunks.push(entry.content);
      const remainder = entry.content.byteLength % tarBlockBytes;
      if (remainder !== 0) {
        chunks.push(Buffer.alloc(tarBlockBytes - remainder, 0));
      }
    }
  }

  // Two 512-byte zero blocks mark end-of-archive.
  chunks.push(Buffer.alloc(tarBlockBytes * 2, 0));

  const tarBuffer = Buffer.concat(chunks);
  const archive = gzipSync(tarBuffer, { level: 6 });
  if (archive.byteLength > maxArchiveBytes) {
    throw new AppArchiveError(
      "archive_too_large",
      `App snapshot exceeds ${Math.round(maxArchiveBytes / (1_024 * 1_024))} MiB compressed limit`,
    );
  }

  const sha256 = createHash("sha256").update(tarBuffer).digest("hex");
  return {
    archive,
    sha256,
    fileCount: normalizedEntries.length,
    unpackedBytes,
  };
}

/**
 * The digest `createAppArchive` reports for an archive: SHA-256 of its uncompressed tar stream,
 * so an archive is checked against the publish that names it.
 */
export function appArchiveSha256(
  archive: Uint8Array,
  options: ExtractAppArchiveOptions = {},
): string {
  return createHash("sha256").update(inflateAppArchive(archive, options)).digest("hex");
}

function inflateAppArchive(archive: Uint8Array, options: ExtractAppArchiveOptions): Buffer {
  const maxArchiveBytes = options.maxArchiveBytes ?? hostedAppMaxArchiveBytes;
  const maxUnpackedBytes = options.maxUnpackedBytes ?? hostedAppMaxUnpackedBytes;
  const maxFileCount = options.maxFileCount ?? hostedAppMaxFileCount;

  if (archive.byteLength === 0) {
    throw new AppArchiveError("corrupt_archive", "App archive is empty");
  }
  if (archive.byteLength > maxArchiveBytes) {
    throw new AppArchiveError(
      "archive_too_large",
      `App archive exceeds ${Math.round(maxArchiveBytes / (1_024 * 1_024))} MiB limit`,
    );
  }

  // Account for tar headers (512B per file + up to 512B padding per file + 1KB trailer).
  const maxTarBytes = maxUnpackedBytes + maxFileCount * tarBlockBytes * 2 + tarBlockBytes * 4;

  let tarBuffer: Buffer;
  try {
    tarBuffer = gunzipSync(archive, { maxOutputLength: maxTarBytes });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ERR_BUFFER_TOO_LARGE") {
      throw new AppArchiveError("unpacked_too_large", "App archive exceeds unpacked size limit");
    }
    throw new AppArchiveError("corrupt_archive", "App archive is not valid gzip data");
  }

  return tarBuffer;
}

/**
 * Extracts and validates a POSIX ustar `.tar.gz` buffer with strict size, path,
 * link-type, and secret-file limits.
 */
export function extractAppArchive(
  archive: Uint8Array,
  options: ExtractAppArchiveOptions = {},
): readonly AppArchiveEntry[] {
  const maxUnpackedBytes = options.maxUnpackedBytes ?? hostedAppMaxUnpackedBytes;
  const maxFileCount = options.maxFileCount ?? hostedAppMaxFileCount;
  const tarBuffer = inflateAppArchive(archive, options);
  if (
    options.expectedSha256 !== undefined &&
    createHash("sha256").update(tarBuffer).digest("hex") !== options.expectedSha256
  ) {
    throw new AppArchiveError("digest_mismatch", "App archive does not match its expected digest");
  }
  if (tarBuffer.byteLength < tarBlockBytes || tarBuffer.byteLength % tarBlockBytes !== 0) {
    throw new AppArchiveError("corrupt_archive", "App archive tar stream is truncated");
  }

  const entries: AppArchiveEntry[] = [];
  const seenPaths = new Set<string>();
  let unpackedBytes = 0;
  let offset = 0;

  while (offset + tarBlockBytes <= tarBuffer.byteLength) {
    if (isZeroBlock(tarBuffer, offset)) {
      break;
    }

    verifyHeaderChecksum(tarBuffer, offset);

    const name = readAsciiString(tarBuffer, offset, tarNameBytes);
    const prefix = readAsciiString(tarBuffer, offset + 345, tarPrefixBytes);
    const rawPath = prefix ? `${prefix}/${name}` : name;
    const mode = readOctal(tarBuffer, offset + 100, 8);
    const size = readOctal(tarBuffer, offset + 124, 12);
    const typeFlag = tarBuffer[offset + 156]!;

    offset += tarBlockBytes;
    const paddedSize = Math.ceil(size / tarBlockBytes) * tarBlockBytes;
    if (offset + paddedSize > tarBuffer.byteLength) {
      throw new AppArchiveError("corrupt_archive", "App archive entry exceeds stream length");
    }

    // Allow explicit directory entries ('5') as no-ops (after checking path safety).
    if (typeFlag === 0x35) {
      if (size !== 0) {
        throw new AppArchiveError("corrupt_archive", "Directory tar entry has non-zero size");
      }
      const trimmedDir = rawPath.replace(/\/+$/u, "");
      if (trimmedDir && trimmedDir !== ".") {
        normalizeArchivePath(trimmedDir);
      }
      offset += paddedSize;
      continue;
    }

    // Only regular files ('0' or NUL) are allowed — reject symlinks, hardlinks, devices, FIFOs, etc.
    if (typeFlag !== 0x30 && typeFlag !== 0x00) {
      throw new AppArchiveError(
        "unsupported_entry",
        `Unsupported tar entry type '${String.fromCharCode(typeFlag)}' for ${rawPath}`,
      );
    }

    const normalizedPath = normalizeArchivePath(rawPath);
    const basename = normalizedPath.slice(normalizedPath.lastIndexOf("/") + 1);
    if (isSecretEnvFileName(basename)) {
      throw new AppArchiveError(
        "secret_file_rejected",
        `Refusing to extract local secret file ${normalizedPath}`,
      );
    }
    if (seenPaths.has(normalizedPath)) {
      throw new AppArchiveError("invalid_path", `Duplicate archive path: ${normalizedPath}`);
    }
    seenPaths.add(normalizedPath);

    if (entries.length + 1 > maxFileCount) {
      throw new AppArchiveError("too_many_files", `App archive exceeds ${maxFileCount} files`);
    }
    unpackedBytes += size;
    if (unpackedBytes > maxUnpackedBytes) {
      throw new AppArchiveError("unpacked_too_large", "App archive exceeds unpacked size limit");
    }

    const content = Buffer.from(tarBuffer.subarray(offset, offset + size));
    entries.push({
      path: normalizedPath,
      content,
      mode: (mode & 0o111) !== 0 ? 0o755 : 0o644,
    });
    offset += paddedSize;
  }

  return entries;
}
