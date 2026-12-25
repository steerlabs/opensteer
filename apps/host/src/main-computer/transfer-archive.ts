import { apiRead } from "@opensteer/shared/browserCookies";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createWriteStream, constants as fsConstants } from "node:fs";
import { mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Writable } from "node:stream";
import type { ArchiveManifestSummary } from "@opensteer/control-plane-protocol/main-computer";
import { sealArchive, type ArchiveManifest } from "@opensteer/deployment-archive";
import {
  noFollowFlag,
  setPrivateDirectoryMode,
  syncDirectory,
} from "@opensteer/shared/privateFiles";
import type { MainComputerRow } from "@opensteer/database";
import type { FastifyInstance } from "fastify";

/** Writes this Home's plaintext archive to `output` (`exportDeployment`). */
export type ExportArchive = (
  output: Writable,
  options: {
    readonly quiesced: boolean;
    readonly archiveId: string;
    /** The move's copies brought the files: the archive carries what is left. */
    readonly copied?: boolean;
  },
) => Promise<{ readonly manifest: ArchiveManifest }>;

/**
 * Where a move's sealed archive waits on the computer it moves from, until the other computer
 * downloads it: inside the Host's own data, readable by this user alone.
 */
export const transferArchivesFolder = "main-computer-transfers";
const archiveFileName = "archive";

/** The Account names transfers `dtr_<uuid>`; anything else is never a path here. */
const safeTransferId = /^[A-Za-z0-9_-]{1,128}$/u;

/** Everything one move keeps on the computer it moves from. */
export function transferFolder(dataDirectory: string, transferId: string): string {
  if (!safeTransferId.test(transferId)) throw new Error("This move's id cannot name a file");
  return join(dataDirectory, transferArchivesFolder, transferId);
}

export function transferArchiveFile(dataDirectory: string, transferId: string): string {
  return join(transferFolder(dataDirectory, transferId), archiveFileName);
}

/** What only this one move's archive opens and downloads with, made by this computer. */
export function newTransferArchiveSecrets(): {
  readonly dataKey: string;
  readonly downloadToken: string;
  readonly archiveId: string;
} {
  return {
    dataKey: randomBytes(32).toString("base64"),
    downloadToken: `otd_${randomBytes(32).toString("base64url")}`,
    archiveId: `arc_${randomUUID()}`,
  };
}

export interface TransferArchiveWritten {
  readonly sizeBytes: number;
  readonly manifest: ArchiveManifestSummary;
}

/**
 * Writes the move's quiesced archive, sealed with `dataKey`, to its private file. It appears under
 * its name only once whole and on disk; writing it again (after a restart) replaces it with one of
 * the same id, key and token. `onProgress` is told the sealed bytes written so far.
 */
export async function writeTransferArchive(input: {
  readonly dataDirectory: string;
  readonly transferId: string;
  readonly deploymentId: string;
  readonly archiveId: string;
  readonly dataKey: Buffer;
  readonly copied?: boolean;
  readonly exportArchive: ExportArchive;
  readonly onProgress?: (bytes: number) => void;
  readonly signal?: AbortSignal;
}): Promise<TransferArchiveWritten> {
  input.signal?.throwIfAborted();
  const file = transferArchiveFile(input.dataDirectory, input.transferId);
  const folder = join(file, "..");
  const root = join(folder, "..");
  await mkdir(root, { recursive: true, mode: 0o700 });
  await setPrivateDirectoryMode(root);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await setPrivateDirectoryMode(folder);
  // Whatever an interrupted write left goes: this write starts over. The move's copies stay.
  for (const name of await readdir(folder))
    if (name === archiveFileName || name.startsWith(`.${archiveFileName}.`))
      await rm(join(folder, name), { force: true });
  input.signal?.throwIfAborted();
  const partial = join(folder, `.${archiveFileName}.${randomUUID()}.partial`);
  const output = createWriteStream(partial, { flags: "wx", mode: 0o600 });
  const seal = sealArchive(input.dataKey, {
    archiveId: input.archiveId,
    deploymentId: input.deploymentId,
  });
  let sizeBytes = 0;
  // Piped before anything is counted or exported, so every sealed byte reaches the file.
  const piped = pipeline(seal, output);
  seal.on("data", (chunk: Buffer) => {
    sizeBytes += chunk.byteLength;
    input.onProgress?.(sizeBytes);
  });
  const stop = () => seal.destroy(input.signal?.reason as Error);
  input.signal?.addEventListener("abort", stop, { once: true });
  try {
    const exported = input
      .exportArchive(seal, {
        quiesced: true,
        archiveId: input.archiveId,
        ...(input.copied ? { copied: true } : {}),
      })
      .catch((error: unknown) => {
        seal.destroy(error instanceof Error ? error : new Error(String(error)));
        throw error;
      });
    const [exportResult, pipeResult] = await Promise.allSettled([exported, piped]);
    if (exportResult.status === "rejected") throw exportResult.reason;
    if (pipeResult.status === "rejected") throw pipeResult.reason;
    input.signal?.throwIfAborted();
    const manifest = exportResult.value.manifest;
    if (manifest.archiveId !== input.archiveId || !manifest.quiesced)
      throw new Error("The export wrote a different archive than this move asked for");
    const handle = await open(partial, fsConstants.O_RDONLY | noFollowFlag());
    try {
      await handle.sync();
      if ((await handle.stat()).size !== sizeBytes)
        throw new Error("The move's archive on disk is not the size that was written");
    } finally {
      await handle.close();
    }
    await rename(partial, file);
    await syncDirectory(folder);
    return {
      sizeBytes,
      manifest: {
        archiveId: manifest.archiveId,
        createdAt: manifest.createdAt,
        quiesced: manifest.quiesced,
        sourceEpoch: manifest.source.epoch,
        hostVersion: manifest.source.hostVersion,
        postgresMajor: manifest.database.postgresMajor,
        latestMigration: manifest.database.latestMigration,
      },
    };
  } finally {
    input.signal?.removeEventListener("abort", stop);
    if (!seal.destroyed) seal.destroy();
    // The stream may still be opening its file: the partial goes only once it has closed.
    await new Promise<void>((resolve) => {
      if (output.closed) resolve();
      else output.once("close", () => resolve());
      output.destroy();
    });
    await rm(partial, { force: true });
  }
}

/** Removes one move's archive and its folder; nothing when there is none. */
export async function removeTransferArchive(
  dataDirectory: string,
  transferId: string,
): Promise<void> {
  if (!safeTransferId.test(transferId)) return;
  await rm(join(dataDirectory, transferArchivesFolder, transferId), {
    recursive: true,
    force: true,
  });
}

/** Removes every move's archive but `keep`'s (the move still open here, if any). */
export async function removeTransferArchivesExcept(
  dataDirectory: string,
  keep: string | null | (() => Promise<string | null>),
): Promise<void> {
  const root = join(dataDirectory, transferArchivesFolder);
  const names = await readdir(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  if (names.length === 0) return;
  const keepId = typeof keep === "function" ? await keep() : keep;
  for (const name of names)
    if (name !== keepId) await rm(join(root, name), { recursive: true, force: true });
}

/** Errors writing the archive that trying again will not fix: the move ends instead. */
const lastingWriteErrors = new Set([
  "ENOSPC",
  "EDQUOT",
  "EFBIG",
  "EROFS",
  "EACCES",
  "EPERM",
  "ENAMETOOLONG",
]);

/** Whether the archive's write failed for a reason that will not pass by itself. */
export function writeFailureLasts(error: unknown): "disk-full" | "write-failed" | null {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOSPC" || code === "EDQUOT") return "disk-full";
  if (code !== undefined && lastingWriteErrors.has(code)) return "write-failed";
  return null;
}

/** The archive a move serves, once it is written and only while this Home is sealed for it. */
export interface ServedTransferArchive {
  readonly file: string;
  readonly sizeBytes: number;
  readonly downloadToken: string;
}

/**
 * What `registerTransferArchiveDownload` serves for `transferId`, read from the main computer's
 * row: only the move this Home is sealed for, once its archive is written (`attaching` and on),
 * never once Opensteer moved.
 */
export function servedTransferArchive(
  row: MainComputerRow | undefined,
  dataDirectory: string,
  transferId: string,
): ServedTransferArchive | null {
  if (!row || row.supersededEpoch !== null || row.sealedTransferId !== transferId) return null;
  const change = row.change as {
    readonly step?: string;
    readonly transferId?: string | null;
    readonly downloadToken?: string;
    readonly sizeBytes?: number;
  } | null;
  if (
    change?.transferId !== transferId ||
    (change.step !== "attaching" && change.step !== "waiting") ||
    typeof change.downloadToken !== "string" ||
    typeof change.sizeBytes !== "number" ||
    !safeTransferId.test(transferId)
  )
    return null;
  return {
    file: transferArchiveFile(dataDirectory, transferId),
    sizeBytes: change.sizeBytes,
    downloadToken: change.downloadToken,
  };
}

/** Whether a presented download token is this move's, compared in constant time. */
export function sameToken(given: string, expected: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(digest(given), digest(expected));
}

export const notFound = { error: { code: "not_found", message: "Not found.", retryable: false } };

/**
 * The move's sealed archive, for the computer it moves to (`transferArchiveDownloadPath`). That
 * computer has no person's session here: the download token the Account handed it is the only
 * credential, checked in constant time. An unknown move, a wrong or missing token, or no archive
 * yet all answer the same 404. `Range: bytes=N-` resumes a dropped download.
 */
export function registerTransferArchiveDownload(
  app: FastifyInstance,
  served: (transferId: string) => Promise<ServedTransferArchive | null>,
): void {
  app.get<{ Params: { transferId: string } }>(
    "/maintenance/v1/transfers/:transferId/archive",
    apiRead(),
    async (request, reply) => {
      void reply.header("cache-control", "no-store");
      const authorization = request.headers.authorization ?? "";
      const given = /^Bearer ([A-Za-z0-9_-]{1,128})$/u.exec(authorization)?.[1];
      const archive = await served(request.params.transferId).catch(() => null);
      if (!archive || given === undefined || !sameToken(given, archive.downloadToken))
        return reply.code(404).send(notFound);
      let handle;
      try {
        handle = await open(archive.file, fsConstants.O_RDONLY | noFollowFlag());
      } catch {
        return reply.code(404).send(notFound);
      }
      const stat = await handle.stat().catch(() => null);
      if (!stat?.isFile() || stat.size !== archive.sizeBytes) {
        await handle.close();
        return reply.code(404).send(notFound);
      }
      const size = stat.size;
      const range = /^bytes=(\d{1,15})-$/u.exec(request.headers.range ?? "");
      const start = range ? Number(range[1]) : 0;
      if (range && start >= size) {
        await handle.close();
        return reply.code(416).header("content-range", `bytes */${size}`).send();
      }
      void reply
        .header("accept-ranges", "bytes")
        .header("content-length", String(size - start))
        .header("x-content-type-options", "nosniff")
        .type("application/octet-stream");
      if (range) void reply.code(206).header("content-range", `bytes ${start}-${size - 1}/${size}`);
      return reply.send(handle.createReadStream({ start, autoClose: true }));
    },
  );
}
