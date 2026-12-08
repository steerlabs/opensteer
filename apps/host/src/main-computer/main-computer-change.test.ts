import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  DeploymentIdSchema,
  HostInstanceIdSchema,
  OpensteerError,
  type DeviceId,
} from "@opensteer/core";
import type { ArchiveManifest } from "@opensteer/deployment-archive";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { commandTable } from "@opensteer/protocol/command-table";
import type { TransferTarget } from "@opensteer/control-plane-protocol/main-computer";
import { describe, expect, it } from "vitest";
import { AccountRequestError } from "../access/account-directory-client.js";
import { BackupScheduler, writeBackup } from "./backups.js";
import { MainComputerChange, type MainComputerChangePorts } from "./main-computer-change.js";
import {
  FakeMainComputerAccount,
  MemoryMainComputerState,
  MemoryPendingBackupStore,
} from "./main-computer.test-support.js";

const deploymentId = DeploymentIdSchema.parse("dep_01234567-89ab-4cde-8f01-23456789abcd");
const hostInstanceId = HostInstanceIdSchema.parse("hst_01234567-89ab-4cde-8f01-23456789abcd");
const mac = { kind: "device", deviceId: "dev_other" as DeviceId } as const;

async function harness(
  input: {
    readonly managed?: boolean;
    readonly seal?: (transferId: string, signal?: AbortSignal) => Promise<void>;
    readonly backup?: (signal?: AbortSignal) => Promise<void>;
    readonly state?: MemoryMainComputerState;
    readonly account?: FakeMainComputerAccount;
  } = {},
) {
  let now = Date.parse("2026-12-07T12:00:00.000Z");
  const state = input.state ?? new MemoryMainComputerState();
  if (!input.state && input.managed !== false) {
    await state.ensure();
    state.row!.leaseUntil = new Date(now + 3_600_000);
  }
  const account = input.account ?? new FakeMainComputerAccount();
  const steps: string[] = [];
  const audits: { readonly computerId: string; readonly name: string }[] = [];
  let renewals = 0;
  const ports: MainComputerChangePorts = {
    state,
    account,
    deploymentId,
    hostInstanceId,
    seal: {
      seal: async (transferId, signal) => {
        steps.push(`seal:${transferId}`);
        await state.seal({ transferId, at: new Date(now) });
        await input.seal?.(transferId, signal);
      },
      unseal: async (transferId) => {
        steps.push(`unseal:${transferId}`);
        await state.unseal(transferId);
      },
    },
    backups: {
      writeQuiesced: async (onProgress, signal) => {
        steps.push("backup");
        onProgress?.(50);
        await input.backup?.(signal);
        onProgress?.(100);
        return { backupId: "bkp_moving", completedAt: new Date(now), sizeBytes: 100 };
      },
    },
    resolveTarget: async (target): Promise<TransferTarget> => {
      if (target.kind === "device" && target.deviceId === "dev_self")
        throw new OpensteerError({
          code: "conflict",
          message: "This is already the main computer.",
        });
      return target.kind === "device"
        ? { kind: "device", deviceId: target.deviceId, name: "Studio Mac" }
        : target;
    },
    estimateBytes: async () => 100,
    renewLease: async () => {
      renewals += 1;
    },
    recordAutomaticMoveAudit: async (target) => {
      audits.push(target);
    },
    retryBaseMs: 1,
    sleep: () => new Promise((resolve) => setImmediate(resolve)),
    now: () => now,
  };
  const change = new MainComputerChange(ports);
  return {
    change,
    state,
    account,
    steps,
    audits,
    renewals: () => renewals,
    advance: (ms: number) => {
      now += ms;
    },
    ports,
  };
}

describe("MainComputerChange", () => {
  it("begins the transfer, seals, writes the quiesced backup, attaches it and waits", async () => {
    const { change, state, account, steps } = await harness();
    const status = await change.start(mac);
    expect(status.change).toEqual({ step: "preparing" });
    await change.idle();
    expect(account.transfers).toEqual([
      {
        request: {
          deploymentId,
          hostInstanceId,
          epoch: 1,
          target: { kind: "device", deviceId: "dev_other", name: "Studio Mac" },
        },
        backupId: "bkp_moving",
      },
    ]);
    expect(account.transfer?.state).toBe("ready");
    expect(steps).toEqual(["seal:trf_1", "backup"]);
    expect(state.row!.sealedTransferId).toBe("trf_1");
    expect(change.status(await state.read())?.change).toEqual({
      step: "waiting-for-other-computer",
    });
    expect(state.writes.filter((write) => write.startsWith("change:"))).toEqual([
      "change:beginning",
      "change:sealing",
      "change:backing-up",
      "change:backing-up",
      "change:attaching",
      "change:waiting",
    ]);
  });

  it("refuses without an Opensteer account, while moving, and to this same computer", async () => {
    const unmanaged = await harness({ managed: false });
    await expect(unmanaged.change.start(mac)).rejects.toMatchObject({ code: "conflict" });

    const { change, state, account } = await harness();
    await expect(
      change.start({ kind: "device", deviceId: "dev_self" as DeviceId }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    expect(account.calls).toEqual([]);
    expect(state.row!.change).toBeNull();

    await change.start(mac);
    await expect(
      change.start({ kind: "cloud-computer", computerId: "cc_1" }),
    ).rejects.toMatchObject({ code: "conflict" });
    await change.idle();
    await expect(
      change.start({ kind: "cloud-computer", computerId: "cc_1" }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("cancels at the Account before it unseals, and clears the move", async () => {
    const { change, state, account, steps } = await harness();
    await change.start(mac);
    await change.idle();
    const status = await change.cancel();
    expect(status.change).toEqual({ step: "stopping" });
    expect(status.target).toEqual({ kind: "mac", name: "Studio Mac" });
    await change.idle();
    expect(account.transfer?.state).toBe("cancelled");
    expect(account.calls.indexOf("transfer.cancel")).toBeGreaterThan(-1);
    expect(steps.at(-1)).toBe("unseal:trf_1");
    expect(state.row!.sealedTransferId).toBeNull();
    expect(state.row!.change).toBeNull();
  });

  it("ends a move the person narrowed authority during: an automatic one starts again, a chosen one stays stopped", async () => {
    const cloudTarget = { computerId: "cc_bought", name: "Cloud Computer" };
    const automatic = await harness();
    await automatic.change.startAutomaticCloudComputerMove(cloudTarget);
    await automatic.change.idle();
    await automatic.change.stopForNarrowing();
    await automatic.change.idle();
    expect(automatic.account.transfer?.state).toBe("cancelled");
    expect(automatic.state.row!.sealedTransferId).toBeNull();
    expect(automatic.state.row!.change).toBeNull();
    // Not declined, and the lease is asked at once: its answer starts the move again.
    expect(automatic.state.row!.declinedCloudComputerIds).toEqual([]);
    expect(automatic.renewals()).toBe(1);
    await expect(automatic.change.startAutomaticCloudComputerMove(cloudTarget)).resolves.toBe(true);

    const chosen = await harness();
    await chosen.change.start({ kind: "cloud-computer", computerId: "cc_chosen" });
    await chosen.change.idle();
    await chosen.change.stopForNarrowing();
    await chosen.change.idle();
    expect(chosen.state.row!.sealedTransferId).toBeNull();
    expect(chosen.state.row!.change).toBeNull();
    expect(chosen.state.row!.declinedCloudComputerIds).toEqual(["cc_chosen"]);
    expect(chosen.renewals()).toBe(0);
  });

  it("answers a narrowing only once the Account confirmed the move ended", async () => {
    const { change, state, account } = await harness();
    await change.start(mac);
    await change.idle();
    const cancelled = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const cancel = account.cancelTransfer.bind(account);
    account.cancelTransfer = async (transferId) => {
      reached.resolve();
      await cancelled.promise;
      await cancel(transferId);
    };
    let answered = false;
    const stopping = change.stopForNarrowing().then(() => {
      answered = true;
    });
    await withTimeout(reached.promise, 5_000, {
      timeoutError: () => new Error("the cancel never reached the Account"),
    });
    for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    // Recorded as stopping, but the Account has not said so: the change waiting on it waits.
    expect(answered).toBe(false);
    expect(state.row!.sealedTransferId).toBe("trf_1");
    cancelled.resolve();
    await stopping;
    expect(account.transfer?.state).toBe("cancelled");
    expect(state.row!.sealedTransferId).toBeNull();
    expect(state.row!.change).toBeNull();
  });

  it("refuses a narrowing as a moved Host does when the move already completed", async () => {
    const { change, state, account, ports } = await harness();
    // The other computer completed first: the Account refuses the cancel, and the lease it asks
    // then says this Host was superseded.
    const completed = new MainComputerChange({
      ...ports,
      renewLease: async () => {
        await state.recordSuperseded({ epoch: 2, at: new Date() });
      },
    });
    await completed.start(mac);
    await completed.idle();
    account.cancelTransfer = async () => {
      throw new AccountRequestError({ request: "Transfer cancel returned HTTP 409", status: 409 });
    };
    await expect(completed.stopForNarrowing()).rejects.toMatchObject({
      code: "conflict",
      reason: "opensteer-moved",
      retryable: false,
    });
    void change;
  });

  it("refuses a narrowing retryably, never answering it, while the Account cannot be reached", async () => {
    const { change, state, account } = await harness();
    await change.start(mac);
    await change.idle();
    account.reachable = false;
    await expect(change.stopForNarrowing()).rejects.toMatchObject({
      retryable: true,
      message: "Couldn't reach Opensteer to stop the move. Try again in a moment.",
    });
    expect(state.row!.sealedTransferId).toBe("trf_1");
    expect(state.row!.change).toMatchObject({ step: "cancelling" });
    // The move stays stopping; the next narrowing is answered once the Account is back.
    account.reachable = true;
    await change.stopForNarrowing();
    expect(state.row!.sealedTransferId).toBeNull();
    change.close();
  });

  it("stays sealed while the Account cannot be reached, and unseals once the cancel lands", async () => {
    const { change, state, account, ports } = await harness();
    let sleeps = 0;
    const offline = new MainComputerChange({
      ...ports,
      sleep: async () => {
        sleeps += 1;
        if (sleeps === 3) account.reachable = true;
        await new Promise((resolve) => setImmediate(resolve));
      },
    });
    await offline.start(mac);
    await offline.idle();
    account.reachable = false;
    await offline.cancel();
    await offline.idle();
    expect(account.calls.filter((call) => call === "transfer.cancel")).toHaveLength(4);
    expect(state.row!.sealedTransferId).toBeNull();
    expect(state.row!.change).toBeNull();
    void change;
  });

  it("never unseals on a refused cancel: it asks the Account through the lease instead", async () => {
    const { change, state, account, renewals } = await harness();
    await change.start(mac);
    await change.idle();
    let refusals = 0;
    account.cancelTransfer = async () => {
      refusals += 1;
      throw new AccountRequestError({ request: "Transfer cancel returned HTTP 409", status: 409 });
    };
    await change.cancel();
    await change.idle({ attempts: 3 });
    expect(refusals).toBeGreaterThan(0);
    expect(renewals()).toBeGreaterThan(0);
    expect(state.row!.sealedTransferId).toBe("trf_1");
    expect(state.row!.change).toMatchObject({ step: "cancelling" });
    // The lease then says the transfer was cancelled: only now does it unseal.
    change.onTransfer({ ...account.transfer!, state: "cancelled" }, new Date());
    await change.idle();
    expect(state.row!.sealedTransferId).toBeNull();
    expect(state.row!.change).toBeNull();
  });

  it("unseals when the lease reports the transfer gone, but never from an answer older than it", async () => {
    const { change, state, advance } = await harness();
    const before = new Date(Date.parse("2026-12-07T11:00:00.000Z"));
    await change.start(mac);
    await change.idle();
    change.onTransfer(null, before);
    await change.idle();
    expect(state.row!.sealedTransferId).toBe("trf_1");
    advance(60_000);
    change.onTransfer(null, new Date(Date.parse("2026-12-07T12:01:00.000Z")));
    await change.idle();
    expect(state.row!.sealedTransferId).toBeNull();
    expect(state.row!.change).toBeNull();
  });

  it("resumes a move a restart interrupted from its recorded step", async () => {
    const first = await harness({
      backup: async () => {
        throw new Error("the computer went to sleep");
      },
    });
    await first.change.start(mac);
    await first.change.idle({ attempts: 1 });
    first.change.close();
    expect(first.state.row!.change).toMatchObject({ step: "backing-up", transferId: "trf_1" });

    const second = await harness({ state: first.state, account: first.account });
    await second.change.resume();
    await second.change.idle();
    expect(first.account.transfer?.state).toBe("ready");
    expect(second.steps).toEqual(["backup"]);
    expect(first.state.row!.change).toMatchObject({ step: "waiting" });
  });

  it("stops the move's backup when the person cancels during it", async () => {
    let started!: () => void;
    const backupStarted = new Promise<void>((resolve) => (started = resolve));
    const { change, state, account } = await harness({
      backup: (signal) =>
        new Promise((_, reject) => {
          started();
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    });
    await change.start(mac);
    await withTimeout(backupStarted, 5_000, {
      timeoutError: () => new Error("Timed out waiting for backup to start"),
    });
    await change.cancel();
    await change.idle();
    expect(account.transfers[0]!.backupId).toBeUndefined();
    expect(account.transfer?.state).toBe("cancelled");
    expect(state.row!.sealedTransferId).toBeNull();
    expect(state.row!.change).toBeNull();
  });

  it("aborts sealing immediately when the person cancels, cancels at the Account, and unseals", async () => {
    let sealStarted!: () => void;
    const sealing = new Promise<void>((resolve) => {
      sealStarted = resolve;
    });
    const { change, state, account, steps } = await harness({
      seal: (_transferId, signal) =>
        new Promise((_, reject) => {
          sealStarted();
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    });
    await change.start(mac);
    await withTimeout(sealing, 5_000, {
      timeoutError: () => new Error("Timed out waiting for sealing to start"),
    });
    await change.cancel();
    await change.idle();
    expect(steps).toEqual(["seal:trf_1", "unseal:trf_1"]);
    expect(account.transfer?.state).toBe("cancelled");
    expect(state.row!.sealedTransferId).toBeNull();
    expect(state.row!.change).toBeNull();
  });

  it("auto-starts a move to a waiting Cloud Computer once, records audit, and does not loop after cancel or failure", async () => {
    const cloudTarget = { computerId: "cc_bought", name: "Cloud Computer" };
    const { change, state, account, audits } = await harness();

    // Auto-start once via the same Change path and record audit.
    await expect(change.startAutomaticCloudComputerMove(cloudTarget)).resolves.toBe(true);
    expect(audits).toEqual([cloudTarget]);
    // A second hint while moving is ignored.
    await expect(change.startAutomaticCloudComputerMove(cloudTarget)).resolves.toBe(false);
    await change.idle();
    expect(account.transfers).toEqual([
      {
        request: {
          deploymentId,
          hostInstanceId,
          epoch: 1,
          target: { kind: "cloud-computer", computerId: "cc_bought" },
        },
        backupId: "bkp_moving",
      },
    ]);
    expect(account.transfer?.state).toBe("ready");
    // Still waiting for the Cloud Computer: another hint does nothing.
    await expect(change.startAutomaticCloudComputerMove(cloudTarget)).resolves.toBe(false);

    // Person cancels: does NOT auto-start for this computer again, but manual start still works.
    await change.cancel();
    await change.idle();
    expect(state.row!.declinedCloudComputerIds).toContain("cc_bought");
    await expect(change.startAutomaticCloudComputerMove(cloudTarget)).resolves.toBe(false);
    expect(account.transfers).toHaveLength(1);

    // Manual start from the Change dialog still works for the same computer id.
    await change.start({ kind: "cloud-computer", computerId: "cc_bought" });
    await change.idle();
    expect(account.transfers).toHaveLength(2);
    expect(audits).toHaveLength(1);
  });

  it("does not loop after beginTransfer refusal or Account-side cancellation, and never auto-starts while sealed", async () => {
    // 1. Account refuses beginTransfer (failure): computer id is remembered as declined.
    const refused = await harness();
    refused.account.beginTransfer = async () => {
      throw new AccountRequestError({
        request: "Transfer begin returned HTTP 409",
        status: 409,
      });
    };
    await expect(
      refused.change.startAutomaticCloudComputerMove({
        computerId: "cc_refused",
        name: "Cloud Computer",
      }),
    ).resolves.toBe(true);
    await refused.change.idle({ attempts: 1 });
    expect(refused.state.row!.change).toBeNull();
    expect(refused.state.row!.declinedCloudComputerIds).toContain("cc_refused");
    await expect(
      refused.change.startAutomaticCloudComputerMove({
        computerId: "cc_refused",
        name: "Cloud Computer",
      }),
    ).resolves.toBe(false);

    // 2. Cloud Computer purchase cancelled while moving: Account cancels transfer -> Mac unseals and returns to normal without looping.
    const cancelledByAccount = await harness();
    await expect(
      cancelledByAccount.change.startAutomaticCloudComputerMove({
        computerId: "cc_cancelled",
        name: "Cloud Computer",
      }),
    ).resolves.toBe(true);
    await cancelledByAccount.change.idle();
    expect(cancelledByAccount.state.row!.sealedTransferId).toBe("trf_1");
    cancelledByAccount.advance(60_000);
    cancelledByAccount.change.onTransfer(null, new Date(Date.parse("2026-12-07T12:01:00.000Z")));
    await cancelledByAccount.change.idle();
    expect(cancelledByAccount.state.row!.sealedTransferId).toBeNull();
    expect(cancelledByAccount.state.row!.change).toBeNull();
    expect(cancelledByAccount.state.row!.declinedCloudComputerIds).toContain("cc_cancelled");
    await expect(
      cancelledByAccount.change.startAutomaticCloudComputerMove({
        computerId: "cc_cancelled",
        name: "Cloud Computer",
      }),
    ).resolves.toBe(false);

    // 3. Never auto-starts while already sealed (even if change row is somehow absent).
    const sealed = await harness();
    await sealed.state.seal({ transferId: "trf_existing", at: new Date() });
    await expect(
      sealed.change.startAutomaticCloudComputerMove({
        computerId: "cc_other",
        name: "Cloud Computer",
      }),
    ).resolves.toBe(false);
    expect(sealed.account.transfers).toHaveLength(0);
  });

  it("cannot be triggered by an agent: no agent mode can run mainComputer.change.start and auto-move is not a command", () => {
    const rule = commandTable["mainComputer.change.start"];
    expect(rule.faces.every((face) => face.personOnly === true)).toBe(true);
    expect(Object.keys(commandTable).filter((key) => key.startsWith("mainComputer."))).toEqual([
      "mainComputer.change.start",
      "mainComputer.change.cancel",
    ]);
  });

  it("resolves an ambiguous move backup completion across retry and restart without creating a second backup", async () => {
    const state = new MemoryMainComputerState();
    await state.ensure();
    const now = Date.parse("2026-12-07T12:00:00.000Z");
    state.row!.leaseUntil = new Date(now + 3_600_000);
    const account = new FakeMainComputerAccount();
    account.partSizeBytes = 64 * 1024;
    account.loseCompleteResponses = 1;
    const pending = new MemoryPendingBackupStore();
    let exports = 0;

    const makeServices = () => {
      const backups = new BackupScheduler({
        state,
        pending,
        write: async ({ quiesced, scope, onProgress, signal }) =>
          writeBackup({
            account,
            deploymentId,
            hostInstanceId,
            epoch: await state.epoch(),
            quiesced,
            pending,
            scope,
            clearPendingOnComplete: false,
            completeAttempts: 1,
            sleep: async () => undefined,
            exportArchive: async (output, options) => {
              exports += 1;
              await pipeline(Readable.from([Buffer.from("quiesced-archive")]), output);
              return {
                manifest: {
                  format: 1,
                  deploymentId,
                  archiveId: options.archiveId,
                  createdAt: "2026-12-07T12:00:00.000Z",
                  quiesced: options.quiesced,
                  source: {
                    hostInstanceId,
                    epoch: 1,
                    shape: { kind: "personal" },
                    hostVersion: "1.2.3",
                    verificationKeys: [],
                  },
                  database: { postgresMajor: 17, latestMigration: "0159_main_computer" },
                } as unknown as ArchiveManifest,
              };
            },
            ...(onProgress ? { onProgress } : {}),
            ...(signal ? { signal } : {}),
          }),
      });
      const change = new MainComputerChange({
        state,
        account,
        deploymentId,
        hostInstanceId,
        seal: {
          seal: async (transferId) => {
            await state.seal({ transferId, at: new Date(now) });
          },
          unseal: async (transferId) => {
            await state.unseal(transferId);
          },
        },
        backups,
        resolveTarget: async () => ({ kind: "device", deviceId: "dev_other", name: "Studio Mac" }),
        renewLease: async () => undefined,
        retryBaseMs: 1,
        sleep: () => new Promise((resolve) => setImmediate(resolve)),
        now: () => now,
      });
      return { backups, change };
    };

    // First run: completeBackup succeeds on the Account, then the response is lost.
    const first = makeServices();
    await first.change.start(mac);
    await first.change.idle({ attempts: 1 });
    first.change.close();
    first.backups.close();
    expect(account.backups.size).toBe(1);
    expect(account.backups.get("bkp_1")?.state).toBe("completed");
    expect(state.row!.change).toMatchObject({ step: "backing-up", transferId: "trf_1" });
    expect(await pending.read("transfer:trf_1")).toMatchObject({
      completion: { backupId: "bkp_1" },
    });

    // Simulated restart: resumes from the persisted pending completion, attaches bkp_1, no second backup.
    const second = makeServices();
    await second.change.resume();
    await second.change.idle();
    second.change.close();
    second.backups.close();
    expect(exports).toBe(1);
    expect(account.backups.size).toBe(1);
    expect(account.transfers[0]?.backupId).toBe("bkp_1");
    expect(account.transfer?.state).toBe("ready");
    expect(state.row!.change).toMatchObject({ step: "waiting", backupId: "bkp_1" });
    expect(await pending.read("transfer:trf_1")).toBeNull();
  });
});
