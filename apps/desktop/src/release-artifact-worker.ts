import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { noFollowFlag } from "@opensteer/shared/privateFiles";
import {
  absent,
  artifactFingerprint,
  tampered,
  type ArtifactCheck,
  type ArtifactReport,
  type ReadArtifact,
} from "./releases/release-artifact.js";

const maximumArtifactBytes = 1 * 1_024 * 1_024 * 1_024;
const maximumArchitectureHeaderBytes = 64 * 1_024;

/**
 * Reads and hashes the files on this thread, so the main one goes on serving the window. It blocks
 * on one file at a time: this thread has nothing else to do.
 */
function readArtifacts(check: ArtifactCheck): ReadArtifact[] {
  const next = new Int32Array(check.next);
  const buffer = Buffer.allocUnsafe(1 * 1_024 * 1_024);
  const read: ReadArtifact[] = [];
  for (;;) {
    const index = Atomics.add(next, 0, 1);
    const file = check.files[index];
    if (!file) return read;
    read.push({ index, ...readArtifact(file, check.realDirectory, buffer) });
  }
}

function readArtifact(
  { path: candidate, label, mustBeExecutable, program }: ArtifactCheck["files"][number],
  realDirectory: string,
  buffer: Buffer,
): Omit<ReadArtifact, "index"> {
  let before: Stats;
  try {
    before = lstatSync(candidate);
  } catch (error) {
    throw absent(error, `${label} is missing from the Desktop release.`);
  }
  if (before.isSymbolicLink() || !before.isFile()) {
    throw tampered(`${label} must be a real regular file.`);
  }
  if (before.size < 1 || before.size > maximumArtifactBytes) {
    throw tampered(`${label} has an invalid size.`);
  }
  if (!realpathSync.native(candidate).startsWith(`${realDirectory}${path.sep}`)) {
    throw tampered(`${label} resolves outside the Desktop release.`);
  }
  const descriptor = openSync(candidate, constants.O_RDONLY | noFollowFlag());
  try {
    const opened = fstatSync(descriptor);
    if (
      !opened.isFile() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.size !== before.size
    ) {
      throw tampered(`${label} changed while it was opened.`);
    }
    if (mustBeExecutable && (opened.mode & 0o111) === 0) {
      throw tampered(`${label} is not executable.`);
    }
    const digest = createHash("sha256");
    const header = program
      ? new Uint8Array(Math.min(maximumArchitectureHeaderBytes, opened.size))
      : null;
    let offset = 0;
    while (offset < opened.size) {
      const length = Math.min(buffer.byteLength, opened.size - offset);
      const bytesRead = readSync(descriptor, buffer, 0, length, offset);
      if (bytesRead === 0) throw tampered(`${label} changed while it was read.`);
      const chunk = buffer.subarray(0, bytesRead);
      digest.update(chunk);
      if (header && offset < header.byteLength)
        header.set(chunk.subarray(0, header.byteLength - offset), offset);
      offset += bytesRead;
    }
    const after = fstatSync(descriptor);
    if (
      after.size !== opened.size ||
      after.mtimeMs !== opened.mtimeMs ||
      after.ctimeMs !== opened.ctimeMs
    ) {
      throw tampered(`${label} changed while it was verified.`);
    }
    return { fingerprint: artifactFingerprint(after), header, sha256: digest.digest("hex") };
  } finally {
    closeSync(descriptor);
  }
}

if (parentPort) {
  let report: ArtifactReport;
  try {
    report = { read: readArtifacts(workerData as ArtifactCheck) };
  } catch (error) {
    report = { error, fields: { ...(error as Error) } };
  }
  parentPort.postMessage(report);
}
