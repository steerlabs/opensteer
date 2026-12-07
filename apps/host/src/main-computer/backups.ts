import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { BackupManifestSummary } from "@opensteer/control-plane-protocol/main-computer";
import { OpensteerError, type DeploymentId, type HostInstanceId } from "@opensteer/core";
import { sealArchive, type ArchiveManifest } from "@opensteer/deployment-archive";
import { mainComputerStanding } from "@opensteer/database";
import type { MainComputerAccount } from "./main-computer-account-client.js";
import { accountUnavailable } from "./main-computer-account-client.js";
import type { MainComputerState } from "./main-computer-state.js";

/** Writes this Home's plaintext archive to `output` (`exportDeployment`). */
export type ExportArchive = (
  output: Writable,
  options: { readonly quiesced: boolean; readonly archiveId: string },
) => Promise<{ readonly manifest: ArchiveManifest }>;

export interface BackupWriteInput {
  readonly account: Pick<
    MainComputerAccount,
    "beginBackup" | "backupPart" | "uploadPart" | "completeBackup" | "abortBackup"
  >;
  readonly deploymentId: DeploymentId;
  readonly hostInstanceId: HostInstanceId;
  readonly epoch: number;
  readonly archiveId: string;
  readonly quiesced: boolean;
  readonly exportArchive: ExportArchive;
  /** Sealed bytes uploaded so far. */
  readonly onProgress?: (bytes: number) => void;
  readonly partAttempts?: number;
  readonly retryDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Stops the backup: it is aborted at the Account, as any failure before completing. */
  readonly signal?: AbortSignal;
}

export interface BackupWritten {
  readonly backupId: string;
  readonly completedAt: Date;
  readonly sizeBytes: number;
}

/**
 * One backup, as the contract says: begin (the data key and part size), stream the live export
 * through the archive's sealing into fixed-size parts, upload each to the URL the Account signs,
 * then complete with the manifest summary; abort on a failure before completing. Memory stays at
 * one part whatever the archive's size, and that part is the only copy kept to retry its upload.
 * The data key lives only in memory, for this backup.
 */
export async function writeBackup(input: BackupWriteInput): Promise<BackupWritten> {
  input.signal?.throwIfAborted();
  const begun = await input.account.beginBackup({
    deploymentId: input.deploymentId,
    hostInstanceId: input.hostInstanceId,
    epoch: input.epoch,
    archiveId: input.archiveId,
    quiesced: input.quiesced,
  });
  const dataKey = Buffer.from(begun.dataKey, "base64");
  const parts: { partNumber: number; etag: string }[] = [];
  let sizeBytes = 0;
  let completing = false;
  try {
    const sleep = input.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)));
    const wait = async (ms: number) => {
      if (!input.signal) {
        await sleep(ms);
        return;
      }
      input.signal.throwIfAborted();
      let onAbort: (() => void) | undefined;
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(input.signal!.reason);
        input.signal!.addEventListener("abort", onAbort, { once: true });
      });
      try {
        await Promise.race([sleep(ms), aborted]);
      } finally {
        if (onAbort) input.signal.removeEventListener("abort", onAbort);
      }
    };
    const upload = async (body: Uint8Array) => {
      const partNumber = parts.length + 1;
      const attempts = input.partAttempts ?? 5;
      for (let attempt = 1; ; attempt += 1) {
        input.signal?.throwIfAborted();
        try {
          // A fresh signed URL each try: one that expired while the last try failed is not reused.
          const target = await input.account.backupPart(begun.backupId, partNumber);
          input.signal?.throwIfAborted();
          const etag = await input.account.uploadPart(target, body);
          parts.push({ partNumber, etag });
          sizeBytes += body.byteLength;
          input.onProgress?.(sizeBytes);
          return;
        } catch (error) {
          if (input.signal?.aborted || attempt >= attempts || !accountUnavailable(error))
            throw error;
          await wait((input.retryDelayMs ?? 1_000) * 2 ** (attempt - 1));
        }
      }
    };
    const seal = sealArchive(dataKey, {
      archiveId: input.archiveId,
      deploymentId: input.deploymentId,
    });
    const sink = new PartWriter(begun.partSizeBytes, upload);
    const stop = () => seal.destroy(input.signal?.reason as Error);
    input.signal?.throwIfAborted();
    input.signal?.addEventListener("abort", stop, { once: true });
    let exported: { readonly manifest: ArchiveManifest };
    try {
      const exportPromise = input
        .exportArchive(seal, { quiesced: input.quiesced, archiveId: input.archiveId })
        .catch((error: unknown) => {
          seal.destroy(error instanceof Error ? error : new Error(String(error)));
          throw error;
        });
      const pipePromise = pipeline(seal, sink);
      const [exportResult, pipeResult] = await Promise.allSettled([exportPromise, pipePromise]);
      if (exportResult.status === "rejected") throw exportResult.reason;
      if (pipeResult.status === "rejected") throw pipeResult.reason;
      exported = exportResult.value;
    } finally {
      input.signal?.removeEventListener("abort", stop);
      if (!seal.destroyed) seal.destroy();
    }
    input.signal?.throwIfAborted();
    const manifest = exported.manifest;
    if (manifest.archiveId !== input.archiveId)
      throw new Error("The export wrote a different archive than the backup began");
    const summary: BackupManifestSummary = {
      archiveId: manifest.archiveId,
      createdAt: manifest.createdAt,
      quiesced: manifest.quiesced,
      sourceEpoch: manifest.source.epoch,
      hostVersion: manifest.source.hostVersion,
      postgresMajor: manifest.database.postgresMajor,
      latestMigration: manifest.database.latestMigration,
    };
    completing = true;
    const completed = await input.account.completeBackup(begun.backupId, {
      parts,
      sizeBytes,
      manifest: summary,
    });
    return {
      backupId: completed.backupId,
      completedAt: new Date(completed.completedAt),
      sizeBytes,
    };
  } catch (error) {
    // Once `complete` was sent its outcome is unknown: the backup may exist, so it is not aborted.
    if (!completing) await input.account.abortBackup(begun.backupId).catch(() => undefined);
    throw error;
  } finally {
    dataKey.fill(0);
  }
}

/** Cuts the sealed stream into parts of exactly `partSize` bytes (the last may be shorter). */
class PartWriter extends Writable {
  readonly #part: Buffer;
  #filled = 0;
  readonly #upload: (body: Uint8Array) => Promise<void>;

  constructor(partSize: number, upload: (body: Uint8Array) => Promise<void>) {
    super();
    this.#part = Buffer.allocUnsafe(partSize);
    this.#upload = upload;
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error) => void) {
    void this.#take(chunk).then(() => callback(), callback);
  }

  override _final(callback: (error?: Error) => void) {
    void (async () => {
      if (this.#filled > 0) await this.#upload(this.#part.subarray(0, this.#filled));
      this.#filled = 0;
    })().then(() => callback(), callback);
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void) {
    this.#part.fill(0);
    callback(error);
  }

  async #take(chunk: Buffer): Promise<void> {
    let offset = 0;
    while (offset < chunk.byteLength) {
      const copied = chunk.copy(this.#part, this.#filled, offset);
      this.#filled += copied;
      offset += copied;
      if (this.#filled === this.#part.byteLength) {
        await this.#upload(this.#part);
        this.#filled = 0;
      }
    }
  }
}

export interface BackupSchedulerOptions {
  readonly state: Pick<MainComputerState, "read" | "recordBackupRunning" | "recordBackupCompleted">;
  /** Writes one backup (`writeBackup` with this Home's identity and export). */
  readonly write: (input: {
    readonly quiesced: boolean;
    readonly onProgress?: (bytes: number) => void;
    readonly signal?: AbortSignal;
  }) => Promise<BackupWritten>;
  readonly onError?: (error: unknown) => void;
  readonly onChanged?: () => void;
  readonly now?: () => number;
  readonly retryBaseMs?: number;
}

const backupEveryMs = 24 * 60 * 60 * 1_000;
const idleCheckMs = 15 * 60 * 1_000;
const retryMaximumMs = 60 * 60 * 1_000;

/**
 * Backs up the main computer: when it is account-managed and current and no backup completed in
 * the last 24 hours, one at a time; a failure is retried with backoff. Never while sealed: the
 * move writes its own, quiesced, through `writeQuiesced`.
 */
export class BackupScheduler {
  readonly #options: BackupSchedulerOptions;
  readonly #now: () => number;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #running: Promise<unknown> | undefined;
  #forceNow = false;
  #failures = 0;
  #closed = false;

  constructor(options: BackupSchedulerOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  /** At boot: a backup interrupted by the last stop is not running any more. */
  async start(): Promise<void> {
    if ((await this.#options.state.read())?.backupStartedAt)
      await this.#options.state.recordBackupRunning(null);
    this.#schedule(0);
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#timer);
  }

  get running(): boolean {
    return this.#running !== undefined;
  }

  /** Re-checks right away (e.g. after a lease renewal or unseal). */
  wake(): void {
    if (!this.#closed && !this.#running) this.#schedule(0);
  }

  /** "Back up now": runs one unless one is running; refused unless this Home may back up. */
  async runNow(): Promise<void> {
    const row = await this.#options.state.read();
    if (!row)
      throw new OpensteerError({
        code: "conflict",
        message: "Backups need this Opensteer to be signed in to an Opensteer account.",
      });
    const standing = mainComputerStanding(row, new Date(this.#now()));
    if (standing !== "ok")
      throw new OpensteerError({
        code: "conflict",
        message:
          standing === "moving"
            ? "Opensteer is moving to another computer; the move writes its own backup."
            : standing === "moved"
              ? "Opensteer moved to another computer."
              : "Opensteer is waiting to reach your Opensteer account; it backs up once it does.",
        retryable: standing !== "moved",
      });
    if (!this.#running) {
      this.#forceNow = true;
      this.#schedule(0);
    }
  }

  /** The move's own backup, written after the seal; waits for a scheduled one to end first. */
  async writeQuiesced(
    onProgress?: (bytes: number) => void,
    signal?: AbortSignal,
  ): Promise<BackupWritten> {
    while (this.#running) await this.#running.catch(() => undefined);
    signal?.throwIfAborted();
    return this.#track(true, onProgress, signal) as Promise<BackupWritten>;
  }

  #schedule(ms: number): void {
    if (this.#closed) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#tick(), ms);
  }

  async #tick(): Promise<void> {
    if (this.#closed || this.#running) return;
    const forced = this.#forceNow;
    this.#forceNow = false;
    let next = idleCheckMs;
    try {
      const row = await this.#options.state.read();
      const now = this.#now();
      if (!row || mainComputerStanding(row, new Date(now)) !== "ok") return;
      const due = (row.lastBackupAt?.getTime() ?? -Infinity) + backupEveryMs;
      if (!forced && due > now) {
        next = due - now;
        return;
      }
      await this.#track(false);
      this.#failures = 0;
      next = backupEveryMs;
    } catch (error) {
      this.#failures += 1;
      next = Math.min(
        (this.#options.retryBaseMs ?? 60_000) * 2 ** Math.min(this.#failures - 1, 10),
        retryMaximumMs,
      );
      this.#options.onError?.(error);
    } finally {
      this.#schedule(next);
    }
  }

  async #track(quiesced: boolean, onProgress?: (bytes: number) => void, signal?: AbortSignal) {
    const run = (async () => {
      await this.#options.state.recordBackupRunning(new Date(this.#now()));
      this.#options.onChanged?.();
      try {
        const written = await this.#options.write({
          quiesced,
          ...(onProgress ? { onProgress } : {}),
          ...(signal ? { signal } : {}),
        });
        await this.#options.state.recordBackupCompleted(written.completedAt);
        return written;
      } finally {
        await this.#options.state.recordBackupRunning(null);
        this.#options.onChanged?.();
      }
    })();
    this.#running = run;
    try {
      return await run;
    } finally {
      this.#running = undefined;
    }
  }
}
