import {
  DeploymentIdSchema,
  HostInstanceIdSchema,
  OpensteerError,
  type DeviceId,
} from "@opensteer/core";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { commandTable } from "@opensteer/protocol/command-table";
import type {
  ArchiveManifestSummary,
  TransferTarget,
} from "@opensteer/control-plane-protocol/main-computer";
import { mainComputerStatus } from "@opensteer/database";
import { describe, expect, it } from "vitest";
import { AccountRequestError } from "../access/account-directory-client.js";
import { MainComputerAccountError } from "./main-computer-account-client.js";
import { MainComputerChange, type MainComputerChangePorts } from "./main-computer-change.js";
import { FakeMainComputerAccount, MemoryMainComputerState } from "./main-computer.test-support.js";

const deploymentId = DeploymentIdSchema.parse("dep_01234567-89ab-4cde-8f01-23456789abcd");
const hostInstanceId = HostInstanceIdSchema.parse("hst_01234567-89ab-4cde-8f01-23456789abcd");
const mac = { kind: "device", deviceId: "dev_other" as DeviceId } as const;
const manifest: ArchiveManifestSummary = {
  archiveId: "arc_00000000-0000-4000-8000-000000000000",
  createdAt: "2026-12-07T12:00:00.000Z",
  quiesced: true,
  sourceEpoch: 1,
  hostVersion: "1.2.3",
  postgresMajor: 17,
  latestMigration: "0159_main_computer",
};

/** What the move wrote with: its archive id and key, and the token it stored beside them. */
interface ArchiveWrite {
  readonly transferId: string;
  readonly archiveId: string;
  readonly dataKey: string;
}

async function harness(
  input: {
    readonly managed?: boolean;
    readonly hasWork?: () => boolean;
    readonly busyOnSeal?: boolean;
    readonly seal?: (transferId: string, signal?: AbortSignal) => Promise<void>;
    readonly write?: (signal?: AbortSignal) => Promise<void>;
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
  const writes: ArchiveWrite[] = [];
  const removed: string[] = [];
  const audits: { readonly computerId: string; readonly name: string }[] = [];
  let renewals = 0;
  const ports: MainComputerChangePorts = {
    state,
    account,
    deploymentId,
    hostInstanceId,
    seal: {
      hasWork: async () => input.hasWork?.() ?? false,
      seal: async (transferId, signal, mode) => {
        steps.push(`seal:${transferId}`);
        await state.seal({ transferId, at: new Date(now) });
        if (mode === "idle-only" && input.busyOnSeal) return "busy";
        return await input.seal?.(transferId, signal);
      },
      unseal: async (transferId) => {
        steps.push(`unseal:${transferId}`);
        await state.unseal(transferId);
      },
    },
    archive: {
      write: async ({ transferId, archiveId, dataKey, onProgress, signal }) => {
        steps.push("write");
        writes.push({ transferId, archiveId, dataKey: dataKey.toString("base64") });
        onProgress?.(50);
        await input.write?.(signal);
        onProgress?.(100);
        return { sizeBytes: 100, manifest: { ...manifest, archiveId } };
      },
      remove: async (transferId) => {
        removed.push(transferId);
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
    sleep: () => new Promise((resolve) => setImmediate(resolve)),
    now: () => now,
  };
  const change = new MainComputerChange(ports);
  return {
    change,
    state,
    account,
    steps,
    writes,
    removed,
    audits,
    renewals: () => renewals,
    advance: (ms: number) => {
      now += ms;
    },
    ports,
  };
}

describe("MainComputerChange", () => {
  it("begins the transfer, seals, writes the quiesced archive here, tells the Account and waits", async () => {
    const { change, state, account, steps, writes, removed } = await harness();
    const status = await change.start(mac);
    expect(status.change).toEqual({ step: "preparing" });
    await change.idle();
    const stored = state.row!.change as Record<string, unknown>;
    // Made here after sealing, and kept with the move so a rewrite makes the same archive.
    expect(stored).toMatchObject({
      archiveId: expect.stringMatching(/^arc_[0-9a-f-]{36}$/u),
      dataKey: expect.stringMatching(/^[A-Za-z0-9+/]{43}=$/u),
      downloadToken: expect.stringMatching(/^otd_[A-Za-z0-9_-]{43}$/u),
      sizeBytes: 100,
    });
    expect(writes).toEqual([
      { transferId: "trf_1", archiveId: stored.archiveId, dataKey: stored.dataKey },
    ]);
    expect(account.transfers).toEqual([
      {
        request: {
          deploymentId,
          hostInstanceId,
          epoch: 1,
          target: { kind: "device", deviceId: "dev_other", name: "Studio Mac" },
          archive: "source",
        },
        archive: {
          dataKey: stored.dataKey,
          downloadToken: stored.downloadToken,
          sizeBytes: 100,
          manifest: { ...manifest, archiveId: stored.archiveId },
        },
      },
    ]);
    expect(account.transfer?.state).toBe("ready");
    expect(steps).toEqual(["seal:trf_1", "write"]);
    expect(removed).toEqual([]);
    expect(state.row!.sealedTransferId).toBe("trf_1");
    expect(mainComputerStatus(await state.read())?.change).toEqual({
      step: "waiting-for-other-computer",
    });
    expect(state.writes.filter((write) => write.startsWith("change:"))).toEqual([
      "change:beginning",
      "change:sealing",
      "change:backing-up",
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

  it("cancels at the Account before it unseals, and clears the move and its archive", async () => {
    const { change, state, account, steps, removed } = await harness();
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
    expect(removed).toEqual(["trf_1"]);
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

  it("resumes a move a restart interrupted, writing the same archive with the same key and token", async () => {
    const first = await harness({
      write: async () => {
        throw new Error("the computer went to sleep");
      },
    });
    await first.change.start(mac);
    await first.change.idle({ attempts: 1 });
    first.change.close();
    const interrupted = first.state.row!.change as Record<string, unknown>;
    expect(interrupted).toMatchObject({ step: "backing-up", transferId: "trf_1" });

    const second = await harness({ state: first.state, account: first.account });
    await second.change.resume();
    await second.change.idle();
    expect(first.account.transfer?.state).toBe("ready");
    expect(second.steps).toEqual(["write"]);
    expect(second.writes).toEqual(first.writes);
    expect(first.state.row!.change).toMatchObject({
      step: "waiting",
      archiveId: interrupted.archiveId,
      dataKey: interrupted.dataKey,
      downloadToken: interrupted.downloadToken,
    });
    expect(first.account.transfers[0]!.archive?.downloadToken).toBe(interrupted.downloadToken);
  });

  it("stops writing the move's archive when the person cancels during it", async () => {
    let started!: () => void;
    const writeStarted = new Promise<void>((resolve) => (started = resolve));
    const { change, state, account, removed } = await harness({
      write: (signal) =>
        new Promise((_, reject) => {
          started();
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    });
    await change.start(mac);
    await withTimeout(writeStarted, 5_000, {
      timeoutError: () => new Error("Timed out waiting for the archive to start"),
    });
    await change.cancel();
    await change.idle();
    expect(account.transfers[0]!.archive).toBeUndefined();
    expect(account.transfer?.state).toBe("cancelled");
    expect(state.row!.sealedTransferId).toBeNull();
    expect(state.row!.change).toBeNull();
    expect(removed).toEqual(["trf_1"]);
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

  it("waits for work on the current computer before starting an automatic cloud move", async () => {
    let busy = true;
    const target = { computerId: "cc_bought", name: "Cloud Computer" };
    const { change, state, account, audits, steps } = await harness({ hasWork: () => busy });
    for (let i = 0; i < 3; i++)
      expect(await change.startAutomaticCloudComputerMove(target)).toBe(false);
    expect(audits).toEqual([]);
    expect(steps).toEqual([]);
    expect(account.transfers).toEqual([]);
    expect(state.row?.change).toBeNull();
    expect(state.row?.declinedCloudComputerIds).toEqual([]);
    busy = false;
    expect(await change.startAutomaticCloudComputerMove(target)).toBe(true);
    await change.idle();
    expect(audits).toEqual([target]);
    expect(steps).toEqual(["seal:trf_1", "write"]);
  });

  it("does not treat an unavailable idle check as a declined Cloud Computer", async () => {
    const target = { computerId: "cc_bought", name: "Cloud Computer" };
    const { change, state, account } = await harness({
      hasWork: () => {
        throw new Error("temporary failure");
      },
    });
    await expect(change.startAutomaticCloudComputerMove(target)).rejects.toThrow(
      "temporary failure",
    );
    expect(account.transfers).toEqual([]);
    expect(state.row?.declinedCloudComputerIds).toEqual([]);
  });

  it("cancels an automatic handoff if work starts during setup and can retry on the next lease", async () => {
    const target = { computerId: "cc_bought", name: "Cloud Computer" };
    const { change, state, account, steps, renewals } = await harness({ busyOnSeal: true });
    expect(await change.startAutomaticCloudComputerMove(target)).toBe(true);
    await change.idle();
    expect(steps).toEqual(["seal:trf_1", "unseal:trf_1"]);
    expect(account.transfer?.state).toBe("cancelled");
    expect(state.row?.sealedTransferId).toBeNull();
    expect(state.row?.change).toBeNull();
    expect(state.row?.declinedCloudComputerIds).toEqual([]);
    expect(renewals()).toBe(1);
  });

  it("still lets the owner explicitly move a busy computer", async () => {
    const { change, steps } = await harness({ hasWork: () => true, busyOnSeal: true });
    await change.start({ kind: "cloud-computer", computerId: "cc_bought" });
    await change.idle();
    expect(steps).toEqual(["seal:trf_1", "write"]);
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
          archive: "source",
        },
        archive: expect.objectContaining({ sizeBytes: 100 }),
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

  it("cannot be triggered by an agent: only the person can move or resume Opensteer and auto-move is not a command", () => {
    const personOnly = [
      "mainComputer.change.start",
      "mainComputer.change.cancel",
      "mainComputer.restore.resume",
    ] as const;
    expect(
      Object.keys(commandTable)
        .filter((key) => key.startsWith("mainComputer."))
        .sort(),
    ).toEqual([...personOnly].sort());
    for (const type of personOnly)
      expect(
        commandTable[type].faces.every((face) => face.personOnly === true),
        type,
      ).toBe(true);
  });

  it("ends the move cleanly when this computer's disk is full: cancelled, unsealed, never retried", async () => {
    const errors: unknown[] = [];
    const { change, state, account, steps, writes, removed, ports } = await harness({
      write: async () => {
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      },
    });
    const full = new MainComputerChange({ ...ports, onError: (error) => errors.push(error) });
    await full.startAutomaticCloudComputerMove({ computerId: "cc_bought", name: "Cloud" });
    await full.idle();
    expect(writes).toHaveLength(1);
    expect(account.transfer?.state).toBe("cancelled");
    expect(steps.at(-1)).toBe("unseal:trf_1");
    expect(state.row!.sealedTransferId).toBeNull();
    expect(state.row!.change).toBeNull();
    expect(removed).toEqual(["trf_1"]);
    // An automatic move is not started again for that computer.
    expect(state.row!.declinedCloudComputerIds).toEqual(["cc_bought"]);
    expect(errors).toEqual([
      expect.objectContaining({
        code: "conflict",
        message: expect.stringMatching(/^This computer's disk is full/u),
      }),
    ]);
    expect(state.writes).toContain("change:cancelling");
    void change;
  });

  it("ends the move once writing the archive failed five times, never sealed for good", async () => {
    const { change, state, account, writes } = await harness({
      write: async () => {
        throw new Error("pg_dump exited 1");
      },
    });
    await change.start(mac);
    await change.idle();
    expect(writes).toHaveLength(5);
    expect(account.transfer?.state).toBe("cancelled");
    expect(state.row!.sealedTransferId).toBeNull();
    expect(state.row!.change).toBeNull();
  });

  it.each([
    [
      "a request it cannot accept",
      new AccountRequestError({ request: "Transfer archive API returned HTTP 400", status: 400 }),
    ],
    [
      "another archive already attached to the open transfer",
      new MainComputerAccountError({
        request: "Transfer archive API returned HTTP 409",
        status: 409,
        refusal: "main-computer-transfer-not-ready",
      }),
    ],
  ])(
    "ends the move when the Account refuses its archive for good (%s): cancelled, unsealed, removed",
    async (_name, refusal) => {
      const errors: unknown[] = [];
      const { state, account, removed, renewals, ports } = await harness();
      let attempts = 0;
      account.attachTransferArchive = async () => {
        attempts += 1;
        throw refusal;
      };
      const change = new MainComputerChange({ ...ports, onError: (error) => errors.push(error) });
      await change.start(mac);
      await change.idle();
      expect(attempts).toBe(1);
      // The lease was asked first: it did not say the transfer is over.
      expect(renewals()).toBe(1);
      expect(account.calls).toContain("transfer.cancel");
      expect(account.transfer?.state).toBe("cancelled");
      expect(state.row!.sealedTransferId).toBeNull();
      expect(state.row!.change).toBeNull();
      expect(removed).toEqual(["trf_1"]);
      expect(errors).toEqual([
        expect.objectContaining({
          code: "conflict",
          retryable: false,
          message: expect.stringMatching(/^Your Opensteer account couldn't take/u),
        }),
      ]);
    },
  );

  it("leaves a refused archive for a transfer that is over to the lease's answer", async () => {
    const notReady = new MainComputerAccountError({
      request: "Transfer archive API returned HTTP 409",
      status: 409,
      refusal: "main-computer-transfer-not-ready",
    });

    // Cancelled at the Account meanwhile: the lease says so, and it unseals with no cancel sent.
    const cancelled = await harness();
    cancelled.account.attachTransferArchive = async () => {
      cancelled.account.transfer = { ...cancelled.account.transfer!, state: "cancelled" };
      throw notReady;
    };
    const ended: MainComputerChange = new MainComputerChange({
      ...cancelled.ports,
      renewLease: async () => {
        ended.onTransfer(cancelled.account.transfer, new Date("2026-12-07T12:05:00.000Z"));
      },
    });
    await ended.start(mac);
    await ended.idle();
    expect(cancelled.account.calls).not.toContain("transfer.cancel");
    expect(cancelled.state.row!.sealedTransferId).toBeNull();
    expect(cancelled.state.row!.change).toBeNull();
    expect(cancelled.removed).toEqual(["trf_1"]);

    // Completed: the lease answers superseded, and nothing is cancelled or unsealed.
    const completed = await harness();
    completed.account.attachTransferArchive = async () => {
      throw notReady;
    };
    const moved = new MainComputerChange({
      ...completed.ports,
      renewLease: async () => {
        await completed.state.recordSuperseded({ epoch: 2, at: new Date() });
      },
    });
    await moved.start(mac);
    await moved.idle({ attempts: 2 });
    moved.close();
    expect(completed.account.calls).not.toContain("transfer.cancel");
    expect(completed.state.row!.sealedTransferId).toBe("trf_1");
    expect(completed.state.row!.change).toMatchObject({ step: "attaching" });
    expect(completed.removed).toEqual([]);

    // Refused for a reason that may pass (here, the credential): sealed, asking again.
    const unauthorized = await harness();
    let attempts = 0;
    unauthorized.account.attachTransferArchive = async () => {
      attempts += 1;
      throw new AccountRequestError({
        request: "Transfer archive API returned HTTP 401",
        status: 401,
      });
    };
    await unauthorized.change.start(mac);
    await unauthorized.change.idle({ attempts: 3 });
    unauthorized.change.close();
    expect(attempts).toBeGreaterThanOrEqual(3);
    expect(unauthorized.account.calls).not.toContain("transfer.cancel");
    expect(unauthorized.state.row!.sealedTransferId).toBe("trf_1");
    expect(unauthorized.state.row!.change).toMatchObject({ step: "attaching" });
  });

  it("writes the archive here for a move an earlier release had begun keeping it with the Account", async () => {
    const { change, state, account, writes } = await harness();
    await account.beginTransfer({
      deploymentId,
      hostInstanceId,
      epoch: 1,
      target: { kind: "device", deviceId: "dev_other", name: "Studio Mac" },
    });
    await state.seal({ transferId: "trf_1", at: new Date() });
    await state.writeChange({
      step: "attaching",
      target: { kind: "device", deviceId: "dev_other", name: "Studio Mac" },
      transferId: "trf_1",
      transferRecordedAt: "2026-12-07T12:00:00.000Z",
      backupId: "bkp_old",
      fraction: 1,
      startedAt: "2026-12-07T12:00:00.000Z",
    });
    await change.resume();
    await change.idle();
    expect(writes).toHaveLength(1);
    expect(account.transfer?.state).toBe("ready");
    expect(account.transfers[0]!.archive).toMatchObject({ sizeBytes: 100 });
    expect(state.row!.change).toMatchObject({ step: "waiting" });
  });
});
