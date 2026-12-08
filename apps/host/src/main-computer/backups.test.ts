import { randomBytes } from "node:crypto";
import { Readable, type Writable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { DeploymentIdSchema, HostInstanceIdSchema } from "@opensteer/core";
import { openArchive, type ArchiveManifest } from "@opensteer/deployment-archive";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BackupScheduler,
  statePendingBackups,
  writeBackup,
  type ExportArchive,
} from "./backups.js";
import {
  FakeMainComputerAccount,
  MemoryMainComputerState,
  MemoryPendingBackupStore,
} from "./main-computer.test-support.js";

const deploymentId = DeploymentIdSchema.parse("dep_01234567-89ab-4cde-8f01-23456789abcd");
const hostInstanceId = HostInstanceIdSchema.parse("hst_01234567-89ab-4cde-8f01-23456789abcd");
const archiveId = "arc_01234567-89ab-4cde-8f01-23456789abcd";

function fakeExport(plaintext: Buffer): ExportArchive {
  return async (output: Writable, options) => {
    await pipeline(Readable.from([plaintext]), output);
    return {
      manifest: {
        format: 1,
        deploymentId,
        archiveId: options.archiveId,
        createdAt: "2026-12-07T12:00:00.000Z",
        quiesced: options.quiesced,
        source: {
          hostInstanceId,
          epoch: 3,
          shape: { kind: "personal" },
          hostVersion: "1.2.3",
          verificationKeys: [],
        },
        database: { postgresMajor: 17, latestMigration: "0159_main_computer" },
      } as unknown as ArchiveManifest,
    };
  };
}

describe("writeBackup", () => {
  it("seals the export into fixed-size parts, uploads each, and completes with the manifest summary", async () => {
    const account = new FakeMainComputerAccount();
    account.partSizeBytes = 64 * 1024;
    const plaintext = randomBytes(300 * 1024);
    const progress: number[] = [];
    const written = await writeBackup({
      account,
      deploymentId,
      hostInstanceId,
      epoch: 3,
      archiveId,
      quiesced: true,
      exportArchive: fakeExport(plaintext),
      onProgress: (bytes) => progress.push(bytes),
    });
    const backup = account.backups.get(written.backupId)!;
    expect(backup.state).toBe("completed");
    expect(backup.request).toEqual({
      deploymentId,
      hostInstanceId,
      epoch: 3,
      archiveId,
      quiesced: true,
    });
    const parts = [...backup.parts.entries()].sort(([a], [b]) => a - b);
    expect(parts.slice(0, -1).every(([, body]) => body.byteLength === 64 * 1024)).toBe(true);
    expect(backup.complete).toEqual({
      parts: parts.map(([partNumber]) => ({ partNumber, etag: `"etag-${partNumber}"` })),
      sizeBytes: written.sizeBytes,
      manifest: {
        archiveId,
        createdAt: "2026-12-07T12:00:00.000Z",
        quiesced: true,
        sourceEpoch: 3,
        hostVersion: "1.2.3",
        postgresMajor: 17,
        latestMigration: "0159_main_computer",
      },
    });
    expect(progress.at(-1)).toBe(written.sizeBytes);
    const sealed = Buffer.concat(parts.map(([, body]) => body));
    const opened = await buffer(
      Readable.from([sealed]).pipe(openArchive(Buffer.from(account.dataKey, "base64"))),
    );
    expect(opened.equals(plaintext)).toBe(true);
  });

  it("retries a dropped part upload with a fresh URL", async () => {
    const account = new FakeMainComputerAccount();
    account.partSizeBytes = 64 * 1024;
    account.failPartUploads = 2;
    const written = await writeBackup({
      account,
      deploymentId,
      hostInstanceId,
      epoch: 1,
      archiveId,
      quiesced: false,
      exportArchive: fakeExport(randomBytes(100 * 1024)),
      sleep: async () => undefined,
    });
    expect(account.backups.get(written.backupId)!.state).toBe("completed");
    expect(account.calls.filter((call) => call === "backup.part:1")).toHaveLength(3);
  });

  it("aborts on a failure before completing, and never after `complete` was sent", async () => {
    const failing = new FakeMainComputerAccount();
    await expect(
      writeBackup({
        account: failing,
        deploymentId,
        hostInstanceId,
        epoch: 1,
        archiveId,
        quiesced: false,
        exportArchive: async () => {
          throw new Error("pg_dump failed");
        },
      }),
    ).rejects.toThrow("pg_dump failed");
    expect([...failing.backups.values()][0]!.state).toBe("aborted");

    const unknown = new FakeMainComputerAccount();
    unknown.partSizeBytes = 64 * 1024;
    unknown.failComplete = true;
    await expect(
      writeBackup({
        account: unknown,
        deploymentId,
        hostInstanceId,
        epoch: 1,
        archiveId,
        quiesced: false,
        exportArchive: fakeExport(randomBytes(1024)),
      }),
    ).rejects.toThrow("complete refused");
    expect(unknown.calls).not.toContain("backup.abort");
  });

  it("retries an ambiguous backup completion without creating a duplicate backup", async () => {
    const account = new FakeMainComputerAccount();
    account.partSizeBytes = 64 * 1024;
    account.loseCompleteResponses = 2;
    const pending = new MemoryPendingBackupStore();
    let exports = 0;
    const written = await writeBackup({
      account,
      deploymentId,
      hostInstanceId,
      epoch: 3,
      quiesced: false,
      pending,
      exportArchive: async (output, options) => {
        exports += 1;
        return fakeExport(randomBytes(100 * 1024))(output, options);
      },
      sleep: async () => undefined,
    });
    expect(exports).toBe(1);
    expect(account.backups.size).toBe(1);
    expect(account.backups.get(written.backupId)?.state).toBe("completed");
    expect(account.calls.filter((call) => call === "backup.begin")).toHaveLength(1);
    expect(account.calls.filter((call) => call === "backup.complete")).toHaveLength(3);
    expect(await pending.read("scheduled")).toBeNull();
  });

  it("persists pending completion in the Home database across restarts, resolving the same backup without re-uploading", async () => {
    const account = new FakeMainComputerAccount();
    account.partSizeBytes = 64 * 1024;
    account.loseCompleteResponses = 1;
    const state = new MemoryMainComputerState();
    await state.ensure();
    let exports = 0;
    const exportArchive: ExportArchive = async (output, options) => {
      exports += 1;
      return fakeExport(randomBytes(80 * 1024))(output, options);
    };
    await expect(
      writeBackup({
        account,
        deploymentId,
        hostInstanceId,
        epoch: 3,
        quiesced: false,
        pending: statePendingBackups(state),
        completeAttempts: 1,
        exportArchive,
        sleep: async () => undefined,
      }),
    ).rejects.toThrow(/Couldn't reach your Opensteer account/u);

    // The Account already completed it; the pending record never holds the data key.
    expect(account.backups.size).toBe(1);
    expect(JSON.stringify(state.row!.pendingBackups)).not.toContain(account.dataKey);

    // Simulated Host restart: a fresh store over the same database resolves the same backup.
    const resolved = await writeBackup({
      account,
      deploymentId,
      hostInstanceId,
      epoch: 3,
      quiesced: false,
      pending: statePendingBackups(state),
      exportArchive,
      sleep: async () => undefined,
    });
    expect(resolved).toMatchObject({ backupId: "bkp_1", replayed: true });
    expect(exports).toBe(1);
    expect(account.backups.size).toBe(1);
    expect(account.calls.filter((call) => call === "backup.begin")).toHaveLength(1);
    expect(account.calls.filter((call) => call === "backup.complete")).toHaveLength(2);
    expect(await statePendingBackups(state).read("scheduled")).toBeNull();
  });

  it("reuses the persisted archiveId when a failure before complete cannot reach the Account to abort", async () => {
    const account = new FakeMainComputerAccount();
    account.partSizeBytes = 64 * 1024;
    const pending = new MemoryPendingBackupStore();
    const seenArchiveIds: string[] = [];
    let failOnce = true;
    await expect(
      writeBackup({
        account,
        deploymentId,
        hostInstanceId,
        epoch: 3,
        quiesced: false,
        pending,
        exportArchive: async (output, options) => {
          seenArchiveIds.push(options.archiveId);
          if (failOnce) {
            failOnce = false;
            account.reachable = false;
            throw new Error("network dropped mid-export");
          }
          return fakeExport(randomBytes(20 * 1024))(output, options);
        },
        sleep: async () => undefined,
      }),
    ).rejects.toThrow("network dropped mid-export");

    // Abort failed because Account was unreachable, so the archiveId stays persisted.
    expect(await pending.read("scheduled")).toMatchObject({ archiveId: seenArchiveIds[0] });

    account.reachable = true;
    const completed = await writeBackup({
      account,
      deploymentId,
      hostInstanceId,
      epoch: 3,
      quiesced: false,
      pending,
      exportArchive: async (output, options) => {
        seenArchiveIds.push(options.archiveId);
        return fakeExport(randomBytes(20 * 1024))(output, options);
      },
      sleep: async () => undefined,
    });
    expect(seenArchiveIds).toEqual([seenArchiveIds[0], seenArchiveIds[0]]);
    expect(account.backups.size).toBe(1);
    expect(completed.backupId).toBe("bkp_1");
    expect(await pending.read("scheduled")).toBeNull();
  });
});

describe("writeBackup stopped", () => {
  it("aborts at the Account when the move that wrote it is cancelled", async () => {
    const account = new FakeMainComputerAccount();
    const controller = new AbortController();
    await expect(
      writeBackup({
        account,
        deploymentId,
        hostInstanceId,
        epoch: 1,
        archiveId,
        quiesced: true,
        signal: controller.signal,
        exportArchive: async (output) => {
          output.write(randomBytes(1024));
          controller.abort(new Error("cancelled"));
          await new Promise((resolve) => output.once("close", resolve));
          throw new Error("export stopped");
        },
      }),
    ).rejects.toThrow();
    expect([...account.backups.values()][0]!.state).toBe("aborted");
  });

  it("aborts immediately during a part upload retry sleep when cancelled", async () => {
    const account = new FakeMainComputerAccount();
    account.partSizeBytes = 64 * 1024;
    account.failPartUploads = 5;
    const controller = new AbortController();
    await expect(
      writeBackup({
        account,
        deploymentId,
        hostInstanceId,
        epoch: 1,
        archiveId,
        quiesced: true,
        signal: controller.signal,
        exportArchive: fakeExport(randomBytes(1024)),
        sleep: () =>
          new Promise(() => {
            controller.abort(new Error("cancelled"));
          }),
      }),
    ).rejects.toThrow();
    expect([...account.backups.values()][0]!.state).toBe("aborted");
    expect(account.calls.filter((call) => call === "backup.part:1")).toHaveLength(1);
  });
});

describe("BackupScheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function scheduler(input: { readonly fail?: number; readonly lastBackupAt?: Date } = {}) {
    const state = new MemoryMainComputerState();
    await state.ensure();
    state.row!.leaseUntil = new Date(Date.now() + 100 * 24 * 3_600_000);
    state.row!.lastBackupAt = input.lastBackupAt ?? null;
    let failures = input.fail ?? 0;
    const writes: boolean[] = [];
    const backups = new BackupScheduler({
      state,
      write: async ({ quiesced }) => {
        writes.push(quiesced);
        if (failures-- > 0) throw new Error("offline");
        return { backupId: `bkp_${writes.length}`, completedAt: new Date(), sizeBytes: 1 };
      },
      retryBaseMs: 1_000,
    });
    return { state, backups, writes };
  }

  it("backs up at start when none completed in the last day, then waits a day", async () => {
    const { backups, writes, state } = await scheduler();
    await backups.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(writes).toEqual([false]);
    expect(state.row!.lastBackupAt).not.toBeNull();
    expect(state.row!.backupStartedAt).toBeNull();
    await vi.advanceTimersByTimeAsync(23 * 3_600_000);
    expect(writes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(writes).toHaveLength(2);
    backups.close();
  });

  it("clears the daily backup's pending record in the write that records it completed", async () => {
    const { backups, state } = await scheduler();
    state.row!.pendingBackups = { scheduled: { stale: true }, "transfer:trf_1": { kept: true } };
    const recorded: Record<string, unknown>[] = [];
    const record = state.recordBackupCompleted.bind(state);
    vi.spyOn(state, "recordBackupCompleted").mockImplementation(async (at, scope) => {
      await record(at, scope);
      recorded.push({ ...state.row!.pendingBackups });
    });
    await backups.start();
    await vi.advanceTimersByTimeAsync(1);
    // One write: by the time lastBackupAt is recorded, the daily pending record is gone.
    expect(recorded).toEqual([{ "transfer:trf_1": { kept: true } }]);
    backups.close();
  });

  it("does not count yesterday's completion, found pending after a crash, as today's backup", async () => {
    const yesterday = new Date(Date.now() - 25 * 3_600_000);
    const state = new MemoryMainComputerState();
    await state.ensure();
    state.row!.leaseUntil = new Date(Date.now() + 100 * 24 * 3_600_000);
    state.row!.lastBackupAt = new Date(Date.now() - 49 * 3_600_000);
    const writes: string[] = [];
    let replayPending = true;
    const backups = new BackupScheduler({
      state,
      write: async () => {
        // The first pass finds yesterday's completion pending and finishes it; the next writes anew.
        if (replayPending) {
          replayPending = false;
          writes.push("replayed");
          return { backupId: "bkp_old", completedAt: yesterday, sizeBytes: 1, replayed: true };
        }
        writes.push("new");
        return { backupId: "bkp_new", completedAt: new Date(), sizeBytes: 1 };
      },
      retryBaseMs: 1_000,
    });
    await backups.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(writes).toEqual(["replayed", "new"]);
    expect(state.row!.lastBackupAt!.getTime()).toBe(Date.now());
    backups.close();
  });

  it("writes a new backup on Back up now even when an old completion was pending", async () => {
    const { backups, state } = await scheduler({
      lastBackupAt: new Date(Date.now() - 3_600_000),
    });
    backups.close();
    const written: string[] = [];
    let replay = true;
    const runner = new BackupScheduler({
      state,
      write: async () => {
        if (replay) {
          replay = false;
          written.push("replayed");
          return {
            backupId: "bkp_old",
            completedAt: new Date(Date.now() - 2 * 3_600_000),
            sizeBytes: 1,
            replayed: true,
          };
        }
        written.push("new");
        return { backupId: "bkp_new", completedAt: new Date(), sizeBytes: 1 };
      },
    });
    await runner.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(written).toEqual([]);
    await runner.runNow();
    await vi.advanceTimersByTimeAsync(1);
    expect(written).toEqual(["replayed", "new"]);
    runner.close();
  });

  it("does not back up again within a day of the last one", async () => {
    const { backups, writes } = await scheduler({
      lastBackupAt: new Date(Date.now() - 3_600_000),
    });
    await backups.start();
    await vi.advanceTimersByTimeAsync(22 * 3_600_000);
    expect(writes).toEqual([]);
    await vi.advanceTimersByTimeAsync(2 * 3_600_000);
    expect(writes).toEqual([false]);
    backups.close();
  });

  it("retries a failed backup with backoff", async () => {
    const { backups, writes } = await scheduler({ fail: 2 });
    await backups.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(writes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(writes).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(writes).toHaveLength(3);
    backups.close();
  });

  it("never backs up while sealed, and refuses Back up now there; the move writes its own, quiesced", async () => {
    const { backups, writes, state } = await scheduler();
    state.row!.sealedTransferId = "trf_1";
    state.row!.sealedAt = new Date();
    await backups.start();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(writes).toEqual([]);
    await expect(backups.runNow()).rejects.toMatchObject({ code: "conflict" });
    await backups.writeQuiesced();
    expect(writes).toEqual([true]);
    backups.close();
  });

  it("refuses Back up now on a Home without an Opensteer account", async () => {
    const backups = new BackupScheduler({
      state: new MemoryMainComputerState(),
      write: async () => {
        throw new Error("never");
      },
    });
    await expect(backups.runNow()).rejects.toMatchObject({ code: "conflict" });
  });

  it("runs Back up now even when a backup already completed within the last day, and at most one at a time", async () => {
    let finish!: () => void;
    const state = new MemoryMainComputerState();
    await state.ensure();
    state.row!.leaseUntil = new Date(Date.now() + 100 * 24 * 3_600_000);
    state.row!.lastBackupAt = new Date(Date.now() - 3_600_000);
    let started = 0;
    const backups = new BackupScheduler({
      state,
      write: async () => {
        started += 1;
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return { backupId: `bkp_${started}`, completedAt: new Date(), sizeBytes: 1 };
      },
    });
    await backups.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(started).toBe(0);

    await backups.runNow();
    await vi.advanceTimersByTimeAsync(1);
    expect(started).toBe(1);
    expect(backups.running).toBe(true);
    expect(state.row!.backupStartedAt).not.toBeNull();

    // Calling Back up now while one is running does not start a second.
    await backups.runNow();
    await vi.advanceTimersByTimeAsync(1);
    expect(started).toBe(1);

    finish();
    await vi.advanceTimersByTimeAsync(1);
    expect(backups.running).toBe(false);
    expect(state.row!.backupStartedAt).toBeNull();
    backups.close();
  });

  it("wakes right away when the lease becomes valid instead of waiting for the idle poll", async () => {
    const { backups, writes, state } = await scheduler();
    state.row!.leaseUntil = null;
    await backups.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(writes).toEqual([]);

    state.row!.leaseUntil = new Date(Date.now() + 24 * 3_600_000);
    backups.wake();
    await vi.advanceTimersByTimeAsync(1);
    expect(writes).toEqual([false]);
    backups.close();
  });

  it("reports a regular-file export failure naming the path without recording backup completion", async () => {
    const state = new MemoryMainComputerState();
    await state.ensure();
    state.row!.leaseUntil = new Date(Date.now() + 24 * 3_600_000);
    const reported: unknown[] = [];
    const account = new FakeMainComputerAccount();
    const backups = new BackupScheduler({
      state,
      write: async ({ quiesced, signal }) =>
        writeBackup({
          account,
          deploymentId,
          hostInstanceId,
          epoch: 1,
          archiveId,
          quiesced,
          exportArchive: async () => {
            throw new Error(
              "agent-home/linked.pem is hard-linked outside the archived tree and cannot be archived",
            );
          },
          ...(signal ? { signal } : {}),
        }),
      onError: (error) => reported.push(error),
      retryBaseMs: 60_000,
    });
    await backups.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(state.row!.lastBackupAt).toBeNull();
    expect(reported).toHaveLength(1);
    expect(String(reported[0])).toContain("agent-home/linked.pem");
    expect([...account.backups.values()][0]!.state).toBe("aborted");
    backups.close();
  });
});
