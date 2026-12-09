import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  BackupIdSchema,
  HostBackupCompleteRequestSchema,
  type BackupManifestSummary,
  type HostBackupCompleteRequest,
} from "@opensteer/control-plane-protocol/main-computer";
import {
  DeploymentIdSchema,
  HostInstanceIdSchema,
  OpensteerError,
  type DeploymentId,
  type HostInstanceId,
} from "@opensteer/core";
import { sealArchive, type ArchiveManifest } from "@opensteer/deployment-archive";
import { mainComputerStanding } from "@opensteer/database";
import { z } from "zod";
import { AccountRequestError } from "../access/account-directory-client.js";
import type { MainComputerAccount } from "./main-computer-account-client.js";
import { accountUnavailable } from "./main-computer-account-client.js";
import type { MainComputerState } from "./main-computer-state.js";

/** Writes this Home's plaintext archive to `output` (`exportDeployment`). */
export type ExportArchive = (
  output: Writable,
  options: { readonly quiesced: boolean; readonly archiveId: string },
) => Promise<{ readonly manifest: ArchiveManifest }>;

const PendingBackupRecordSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  hostInstanceId: HostInstanceIdSchema,
  epoch: z.number().int().min(1),
  scope: z.string().min(1).max(200),
  archiveId: z.string().min(1).max(128),
  quiesced: z.boolean(),
  backupId: BackupIdSchema.optional(),
  completion: z
    .strictObject({
      backupId: BackupIdSchema,
      request: HostBackupCompleteRequestSchema,
    })
    .optional(),
});

export type PendingBackupRecord = z.infer<typeof PendingBackupRecordSchema>;

/**
 * Durable record of an in-flight backup's `archiveId` and, once uploaded, its `complete` payload,
 * kept in the Home database beside the main computer's row. Holds no secrets (never the data key);
 * lets retries and restarts resolve an ambiguous completion or resume the same archive id instead
 * of creating duplicate backups.
 */
export interface PendingBackupStore {
  read(scope: string): Promise<PendingBackupRecord | null>;
  write(record: PendingBackupRecord): Promise<void>;
  clear(scope: string): Promise<void>;
}

/** The file pending backups were kept in before they moved into the Home database. */
export const legacyPendingBackupFileName = "main-computer-pending-backups.json";
const scheduledBackupScope = "scheduled";

export function transferBackupScope(transferId: string): string {
  return `transfer:${transferId}`;
}

/** Pending backups in the Home database (`main_computer.pending_backups`). */
export function statePendingBackups(
  state: Pick<MainComputerState, "readPendingBackup" | "writePendingBackup" | "clearPendingBackup">,
): PendingBackupStore {
  return {
    read: async (scope) => {
      const parsed = PendingBackupRecordSchema.safeParse(await state.readPendingBackup(scope));
      return parsed.success && parsed.data.scope === scope ? parsed.data : null;
    },
    write: (record) => {
      const parsed = PendingBackupRecordSchema.parse(record);
      return state.writePendingBackup(parsed.scope, parsed);
    },
    clear: (scope) => state.clearPendingBackup(scope),
  };
}

export interface BackupWriteInput {
  readonly account: Pick<
    MainComputerAccount,
    "beginBackup" | "backupPart" | "uploadPart" | "completeBackup" | "abortBackup"
  >;
  readonly deploymentId: DeploymentId;
  readonly hostInstanceId: HostInstanceId;
  readonly epoch: number;
  /** Used when starting a new backup; omitted or ignored when resuming a persisted pending backup. */
  readonly archiveId?: string;
  readonly quiesced: boolean;
  readonly exportArchive: ExportArchive;
  /** Persists the archive id before upload and the completion payload before `completeBackup`. */
  readonly pending?: PendingBackupStore;
  /** Separates scheduled backups from a move's transfer-scoped quiesced backup. */
  readonly scope?: string;
  /** When false, the caller clears `pending` after recording the backup in its own state. */
  readonly clearPendingOnComplete?: boolean;
  /** Sealed bytes uploaded so far. */
  readonly onProgress?: (bytes: number) => void;
  readonly partAttempts?: number;
  readonly completeAttempts?: number;
  readonly retryDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Stops the backup: it is aborted at the Account, as any failure before completing. */
  readonly signal?: AbortSignal;
}

export interface BackupWritten {
  readonly backupId: string;
  readonly completedAt: Date;
  readonly sizeBytes: number;
  /** Completed from a pending record an earlier pass left, not from a backup written now. */
  readonly replayed?: true;
}

function permanentBackupRefusal(error: unknown): boolean {
  return (
    error instanceof AccountRequestError &&
    (error.status === 400 || error.status === 404 || error.status === 409 || error.status === 410)
  );
}

function matchesPending(
  record: PendingBackupRecord | null,
  input: Pick<BackupWriteInput, "deploymentId" | "hostInstanceId" | "epoch" | "quiesced">,
): record is PendingBackupRecord {
  return (
    record !== null &&
    record.deploymentId === input.deploymentId &&
    record.hostInstanceId === input.hostInstanceId &&
    record.epoch === input.epoch &&
    record.quiesced === input.quiesced
  );
}

/**
 * One backup, as the contract says: persist the archive id before beginning, stream the live
 * export through the archive's sealing into fixed-size parts, upload each to the URL the Account
 * signs, persist the completion payload, then complete (retrying on ambiguous errors); abort on a
 * failure before completing. Memory stays at one part whatever the archive's size, and that part
 * is the only copy kept to retry its upload. The data key lives only in memory, for this backup.
 */
export async function writeBackup(input: BackupWriteInput): Promise<BackupWritten> {
  input.signal?.throwIfAborted();
  const scope = input.scope ?? scheduledBackupScope;
  const clearOnComplete = input.clearPendingOnComplete !== false;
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
  const completeWithRetry = async (
    backupId: string,
    request: HostBackupCompleteRequest,
    replayed = false,
  ): Promise<BackupWritten> => {
    const attempts = input.completeAttempts ?? 5;
    for (let attempt = 1; ; attempt += 1) {
      input.signal?.throwIfAborted();
      try {
        const completed = await input.account.completeBackup(backupId, request);
        if (clearOnComplete) await input.pending?.clear(scope);
        return {
          backupId: completed.backupId,
          completedAt: new Date(completed.completedAt),
          sizeBytes: request.sizeBytes,
          ...(replayed ? { replayed: true as const } : {}),
        };
      } catch (error) {
        if (permanentBackupRefusal(error)) {
          await input.pending?.clear(scope);
          throw error;
        }
        if (input.signal?.aborted || attempt >= attempts || !accountUnavailable(error)) {
          throw error;
        }
        await wait((input.retryDelayMs ?? 1_000) * 2 ** (attempt - 1));
      }
    }
  };

  const existing = input.pending ? await input.pending.read(scope) : null;
  if (matchesPending(existing, input) && existing.completion) {
    return completeWithRetry(existing.completion.backupId, existing.completion.request, true);
  }

  const archiveId = matchesPending(existing, input)
    ? existing.archiveId
    : (input.archiveId ?? `arc_${randomUUID()}`);
  if (!matchesPending(existing, input)) {
    await input.pending?.write({
      deploymentId: input.deploymentId,
      hostInstanceId: input.hostInstanceId,
      epoch: input.epoch,
      scope,
      archiveId,
      quiesced: input.quiesced,
    });
  }

  let begun;
  try {
    begun = await input.account.beginBackup({
      deploymentId: input.deploymentId,
      hostInstanceId: input.hostInstanceId,
      epoch: input.epoch,
      archiveId,
      quiesced: input.quiesced,
    });
  } catch (error) {
    if (permanentBackupRefusal(error)) await input.pending?.clear(scope);
    throw error;
  }
  await input.pending?.write({
    deploymentId: input.deploymentId,
    hostInstanceId: input.hostInstanceId,
    epoch: input.epoch,
    scope,
    archiveId,
    quiesced: input.quiesced,
    backupId: begun.backupId,
  });

  const dataKey = Buffer.from(begun.dataKey, "base64");
  const parts: { partNumber: number; etag: string }[] = [];
  let sizeBytes = 0;
  let completing = false;
  try {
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
      archiveId,
      deploymentId: input.deploymentId,
    });
    const sink = new PartWriter(begun.partSizeBytes, upload);
    const stop = () => seal.destroy(input.signal?.reason as Error);
    input.signal?.throwIfAborted();
    input.signal?.addEventListener("abort", stop, { once: true });
    let exported: { readonly manifest: ArchiveManifest };
    try {
      const exportPromise = input
        .exportArchive(seal, { quiesced: input.quiesced, archiveId })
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
    if (manifest.archiveId !== archiveId)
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
    const completeRequest: HostBackupCompleteRequest = {
      parts,
      sizeBytes,
      manifest: summary,
    };
    await input.pending?.write({
      deploymentId: input.deploymentId,
      hostInstanceId: input.hostInstanceId,
      epoch: input.epoch,
      scope,
      archiveId,
      quiesced: input.quiesced,
      backupId: begun.backupId,
      completion: { backupId: begun.backupId, request: completeRequest },
    });
    completing = true;
    return await completeWithRetry(begun.backupId, completeRequest);
  } catch (error) {
    // Once `complete` was sent its outcome is unknown: the backup may exist, so it is not aborted.
    if (!completing) {
      const aborted = await input.account
        .abortBackup(begun.backupId)
        .then(() => true)
        .catch(
          (abortError: unknown) =>
            abortError instanceof AccountRequestError && abortError.status === 404,
        );
      if (aborted) await input.pending?.clear(scope);
    }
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
  readonly state: Pick<
    MainComputerState,
    "read" | "recordBackupRunning" | "recordBackupCompleted" | "clearPendingBackup"
  >;
  /** Writes one backup (`writeBackup` with this Home's identity and export). */
  readonly write: (input: {
    readonly quiesced: boolean;
    readonly scope: string;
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
    transferId?: string,
  ): Promise<BackupWritten> {
    while (this.#running) await this.#running.catch(() => undefined);
    signal?.throwIfAborted();
    const scope = transferId ? transferBackupScope(transferId) : "quiesced";
    return this.#track(true, scope, onProgress, signal) as Promise<BackupWritten>;
  }

  /** Clears the persisted pending backup for `transferId` once the move recorded or cancelled it. */
  async clearPendingBackup(transferId: string): Promise<void> {
    await this.#options.state.clearPendingBackup(transferBackupScope(transferId));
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
      const written = (await this.#track(false, scheduledBackupScope)) as BackupWritten;
      this.#failures = 0;
      // A completion an earlier pass left was finished, not this pass's backup: check again now,
      // so the next one is due from that backup's time (and "Back up now" still writes a new one).
      if (written.replayed) {
        this.#forceNow = forced;
        next = 0;
      } else next = backupEveryMs;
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

  async #track(
    quiesced: boolean,
    scope: string,
    onProgress?: (bytes: number) => void,
    signal?: AbortSignal,
  ) {
    const run = (async () => {
      await this.#options.state.recordBackupRunning(new Date(this.#now()));
      this.#options.onChanged?.();
      try {
        const written = await this.#options.write({
          quiesced,
          scope,
          ...(onProgress ? { onProgress } : {}),
          ...(signal ? { signal } : {}),
        });
        // Recorded and cleared in one write: a restart never finds this completion pending. A
        // move clears its own once it recorded the backup id, so it resolves the same backup.
        await this.#options.state.recordBackupCompleted(
          written.completedAt,
          scope.startsWith("transfer:") ? undefined : scope,
        );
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
