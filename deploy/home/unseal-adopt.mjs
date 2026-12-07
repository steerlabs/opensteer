#!/usr/bin/env node
/**
 * Streams a sealed Opensteer deployment archive (OSDEPARC v1, AES-256-GCM) from
 * stdin, authenticates its header against the expected archiveId/deploymentId
 * and each chunk under HKDF-SHA256(dataKey, salt, "opensteer-deployment-archive-v1"),
 * and pipes the decrypted plaintext directly into `deployment-transfer adopt --input -`.
 *
 * Plaintext never touches disk. Runs inside the Host container using only Node
 * built-ins so no extra runtime dependencies are required.
 */
import { spawn } from "node:child_process";
import { createDecipheriv, hkdfSync } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

const MAGIC = Buffer.from("OSDEPARC", "ascii");
const VERSION = 1;
const TAG_BYTES = 16;
const SALT_BYTES = 32;
const KEY_BYTES = 32;
const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
const MAX_ID_BYTES = 256;

class SealedArchiveError extends Error {
  constructor(message) {
    super(message);
    this.name = "SealedArchiveError";
  }
}

function usage() {
  process.stderr.write(
    "Usage: unseal-adopt.mjs --data-key-file <0600-file> --expected-archive-id <id> --expected-deployment-id <id> -- <script> [args...]\n",
  );
}

function parseCli(argv) {
  const separator = argv.indexOf("--");
  if (separator < 0 || separator === argv.length - 1) return null;
  const own = argv.slice(0, separator);
  const child = argv.slice(separator + 1);
  let dataKeyFile = "";
  let expectedArchiveId = "";
  let expectedDeploymentId = "";
  for (let index = 0; index < own.length; index += 2) {
    const flag = own[index];
    const value = own[index + 1];
    if (!value) return null;
    if (flag === "--data-key-file") dataKeyFile = value;
    else if (flag === "--expected-archive-id") expectedArchiveId = value;
    else if (flag === "--expected-deployment-id") expectedDeploymentId = value;
    else return null;
  }
  if (!dataKeyFile || !expectedArchiveId || !expectedDeploymentId) return null;
  return { dataKeyFile, expectedArchiveId, expectedDeploymentId, child };
}

async function readPrivateDataKey(filePath) {
  const handle = await open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw new Error("The data key path must be a regular file");
    if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
      throw new Error("The data key file must be readable only by its owner (mode 0600)");
    }
    const encoded = (await handle.readFile("utf8")).trim();
    if (!/^[A-Za-z0-9+/]{43}=$/u.test(encoded)) {
      throw new Error("The data key file does not hold a valid 32-byte base64 key");
    }
    const key = Buffer.from(encoded, "base64");
    if (key.byteLength !== KEY_BYTES) {
      throw new Error("The archive data key must be 32 bytes");
    }
    return key;
  } finally {
    await handle.close();
  }
}

function nonce(index) {
  const value = Buffer.alloc(12);
  value.writeBigUInt64BE(index, 4);
  return value;
}

function associated(header, index, final) {
  const trailer = Buffer.alloc(9);
  trailer.writeBigUInt64BE(index, 0);
  trailer.writeUInt8(final ? 1 : 0, 8);
  return Buffer.concat([header, trailer]);
}

function createUnsealTransform(key, expectedArchiveId, expectedDeploymentId) {
  let buffered = Buffer.alloc(0);
  let headerBytes;
  let subkey;
  let chunkBytes = 0;
  let index = 0n;
  let finished = false;

  const readHeader = () => {
    const fixed = MAGIC.byteLength + 1 + 4 + SALT_BYTES;
    if (buffered.byteLength < fixed + 2) return false;
    if (!buffered.subarray(0, MAGIC.byteLength).equals(MAGIC)) {
      throw new SealedArchiveError("This is not a sealed Opensteer archive");
    }
    if (buffered.readUInt8(MAGIC.byteLength) !== VERSION) {
      throw new SealedArchiveError("This sealed archive version is not supported");
    }
    chunkBytes = buffered.readUInt32BE(MAGIC.byteLength + 1);
    if (chunkBytes < 1 || chunkBytes > MAX_CHUNK_BYTES) {
      throw new SealedArchiveError("This sealed archive chunk size is not valid");
    }
    const salt = buffered.subarray(MAGIC.byteLength + 5, fixed);
    let offset = fixed;
    const ids = [];
    for (let field = 0; field < 2; field += 1) {
      if (buffered.byteLength < offset + 2) return false;
      const length = buffered.readUInt16BE(offset);
      if (length < 1 || length > MAX_ID_BYTES) {
        throw new SealedArchiveError("This sealed archive header is not valid");
      }
      if (buffered.byteLength < offset + 2 + length) return false;
      ids.push(buffered.subarray(offset + 2, offset + 2 + length).toString("utf8"));
      offset += 2 + length;
    }
    if (ids[0] !== expectedArchiveId) {
      throw new SealedArchiveError(
        "The sealed archive header archiveId does not match the claimed transfer",
      );
    }
    if (ids[1] !== expectedDeploymentId) {
      throw new SealedArchiveError(
        "The sealed archive header deploymentId does not match the claimed transfer",
      );
    }
    headerBytes = Buffer.from(buffered.subarray(0, offset));
    subkey = Buffer.from(
      hkdfSync("sha256", key, Buffer.from(salt), "opensteer-deployment-archive-v1", KEY_BYTES),
    );
    buffered = buffered.subarray(offset);
    return true;
  };

  return new Transform({
    transform(chunk, _encoding, callback) {
      try {
        buffered = buffered.byteLength ? Buffer.concat([buffered, chunk]) : chunk;
        if (!headerBytes && !readHeader()) return callback();
        for (;;) {
          if (buffered.byteLength === 0) break;
          if (finished) throw new SealedArchiveError("The sealed archive continues past its end");
          if (buffered.byteLength < 5) break;
          const final = buffered.readUInt8(0);
          const length = buffered.readUInt32BE(1);
          if (final > 1 || length > chunkBytes) {
            throw new SealedArchiveError("A sealed archive chunk is not valid");
          }
          if (buffered.byteLength < 5 + length + TAG_BYTES) break;
          const decipher = createDecipheriv("aes-256-gcm", subkey, nonce(index));
          decipher.setAAD(associated(headerBytes, index, final === 1));
          decipher.setAuthTag(buffered.subarray(5 + length, 5 + length + TAG_BYTES));
          let plaintext;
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
          buffered = buffered.subarray(5 + length + TAG_BYTES);
          index += 1n;
          if (final === 1) finished = true;
          if (plaintext.byteLength) this.push(plaintext);
        }
        callback();
      } catch (error) {
        callback(error);
      }
    },
    flush(callback) {
      if (!finished || buffered.byteLength) {
        return callback(new SealedArchiveError("The sealed archive was cut short"));
      }
      callback();
    },
    destroy(error, callback) {
      if (subkey) subkey.fill(0);
      callback(error);
    },
  });
}

async function main() {
  const parsed = parseCli(process.argv.slice(2));
  if (!parsed) {
    usage();
    return 2;
  }
  const key = await readPrivateDataKey(parsed.dataKeyFile);
  let unsealError = null;
  let childExited = false;
  let childCode = 1;
  try {
    const child = spawn(process.execPath, parsed.child, {
      env: process.env,
      stdio: ["pipe", "inherit", "inherit"],
    });
    const exited = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => {
        childExited = true;
        childCode = code ?? (signal ? 128 : 1);
        resolve(childCode);
      });
    });

    const unseal = createUnsealTransform(
      key,
      parsed.expectedArchiveId,
      parsed.expectedDeploymentId,
    );
    unseal.once("error", (error) => {
      if (error instanceof SealedArchiveError) unsealError = error;
    });

    // If the child exits early (e.g. exit 3 for update-required), downstream EPIPE or
    // premature close must not mask the child's exit code. Only a genuine SealedArchiveError
    // terminates the child and forces exit 1.
    let pipeError = null;
    try {
      await pipeline(process.stdin, unseal, child.stdin);
    } catch (error) {
      pipeError = error;
      if (error instanceof SealedArchiveError) unsealError = error;
      if (unsealError && !childExited) child.kill("SIGTERM");
    }

    const code = await exited;
    if (unsealError) {
      process.stderr.write(`${unsealError.message}\n`);
      return 1;
    }
    if (code !== 0) return code;
    if (pipeError) {
      process.stderr.write(
        `${pipeError instanceof Error ? pipeError.message : String(pipeError)}\n`,
      );
      return 1;
    }
    return 0;
  } finally {
    key.fill(0);
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
