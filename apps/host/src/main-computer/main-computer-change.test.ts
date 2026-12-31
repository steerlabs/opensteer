import {
  DeploymentIdSchema,
  HostInstanceIdSchema,
  OpensteerError,
  isRaisedBeforeEffect,
  type DeviceId,
} from "@opensteer/core";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { commandTable } from "@opensteer/protocol/command-table";
import type {
  ArchiveManifestSummary,
  TransferTarget,
} from "@opensteer/control-plane-protocol/main-computer";
import { mainComputerStatus } from "@opensteer/database";
import { describe, expect, it, vi } from "vitest";
import { AccountRequestError } from "../access/account-directory-client.js";
import { MainComputerAccountError } from "./main-computer-account-client.js";
import type { MachineSummary } from "@opensteer/protocol";
import {
  MainComputerChange,
  offeredMoveCopies,
  requireReadyMoveDevice,
  type MainComputerChangePorts,
} from "./main-computer-change.js";
import { FakeMainComputerAccount, MemoryMainComputerState } from "./main-computer.test-support.js";
import { MoveCopies, type SameName } from "./move-copies.js";
import { SealStillInFlight } from "./seal.js";

const computer = {
  id: "desk",
  kind: "computer",
  ownership: "mine",
  status: "online",
  device: { platform: "linux" },
} as MachineSummary;

it("rechecks the same device list before a move and marks refusals before effect", () => {
  requireReadyMoveDevice([computer], computer.id, true);
  for (const [patch, reason, takesCopies] of [
    // Its files would all have to travel while the agents stand still.
    [{}, "device-needs-update", false],
    [{ status: "offline" }, "device-offline"],
    [{ status: "offline", asleepSince: "2026-12-07T10:00:00.000Z" }, "device-asleep"],
    [{ status: "updating" }, "device-needs-update"],
    [{ ownership: "deployment" }, undefined],
    [{ kind: "home" }, undefined],
    [{ device: { platform: "android" } }, undefined],
  ] as const) {
    let refusal: unknown;
    try {
      requireReadyMoveDevice(
        [{ ...computer, ...patch } as MachineSummary],
        computer.id,
        takesCopies ?? true,
      );
    } catch (error) {
      refusal = error;
    }
    expect(isRaisedBeforeEffect(refusal)).toBe(true);
    expect((refusal as OpensteerError).reason).toBe(reason);
  }
});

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
    readonly seal?: (transferId: string, signal?: AbortSignal) => Promise<void>;
    readonly write?: (signal?: AbortSignal) => Promise<void>;
    readonly state?: MemoryMainComputerState;
    readonly account?: FakeMainComputerAccount;
    readonly copies?: MainComputerChangePorts["copies"];
    readonly targetGone?: () => boolean;
  } = {},
) {
  let now = Date.parse("2026-12-07T12:00:00.000Z");
  const state = input.state ?? new MemoryMainComputerState();
  if (!input.state && input.managed !== false) {
    await state.ensure();
    state.row!.leaseUntil = new Date(now + 3_600_000);
    if (input.copies) await state.recordWaitingCloudComputer("cc_1");
  }
  const account = input.account ?? new FakeMainComputerAccount();
  const steps: string[] = [];
  const writes: ArchiveWrite[] = [];
  const removed: string[] = [];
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
    archive: {
      write: async ({ transferId, archiveId, dataKey, copied, onProgress, signal }) => {
        steps.push(copied ? "write what is left" : "write");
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
    targetGone: async () => input.targetGone?.() ?? false,
    estimateBytes: async () => 100,
    ...(input.copies ? { copies: input.copies } : {}),
    renewLease: async () => {
      renewals += 1;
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
    renewals: () => renewals,
    advance: (ms: number) => {
      now += ms;
    },
    ports,
  };
}

/** What Stop names: the switch or the copying a person's app shows. */
const shown = (state: MemoryMainComputerState) => mainComputerStatus(state.row)!.startedAt;

it("says that Opensteer stayed when the Account refuses a move at its start", async () => {
  const { change, state, account, steps, writes } = await harness();
  const begin = vi
    .spyOn(account, "beginTransfer")
    .mockRejectedValue(
      new AccountRequestError({ request: "Transfer begin returned HTTP 409", status: 409 }),
    );
  await change.start(mac);
  await change.idle({ attempts: 1 });
  expect(mainComputerStatus(state.row)).toMatchObject({
    state: "ok",
    change: null,
    stayed: { reason: "write-failed" },
  });
  // Nothing paused, nothing written, and it isn't asked again.
  expect([steps, writes, state.row!.sealedAt]).toEqual([[], [], null]);
  expect(begin).toHaveBeenCalledTimes(1);

  begin.mockRestore();
  await change.start(mac);
  await change.idle();
  expect(mainComputerStatus(state.row)).not.toHaveProperty("stayed");
  expect(account.transfer?.state).toBe("ready");
});

describe("a move whose files travel first", () => {
  const cloud = { kind: "cloud-computer", computerId: "cc_1" } as const;
  /** The copies as the targets' computers bring them on. */
  const fakeCopies = () => ({
    asked: true,
    heard: { host: 1, "agent-home": 1 },
    asks(name: "host" | "agent-home") {
      return this.heard[name];
    },
    caughtUp: false,
    done: null as string | null,
    fraction: null as number | null,
    confirmed: null as { held: number; total: number } | null,
    begin: () => undefined,
    reach: async () => true,
    tooOld: (_transferId: string) => false,
    same: null as SameName | null,
    sameName(transferId: string) {
      return transferId === "trf_1" ? this.same : null;
    },
    completed(seal: string) {
      return this.done === "always" || this.done === seal;
    },
    agentHome: async () => "/Users/me/Opensteer",
  });
  const recorded = (state: MemoryMainComputerState) =>
    state.row!.change as { step: string; fraction: number; archiveId: string; dataKey: string };

  it("lets everybody work until little is left, then seals and writes only what is left", async () => {
    const copies = fakeCopies();
    copies.done = "always";
    const { change, state, account, steps } = await harness({ copies });
    await change.start(cloud);
    copies.fraction = 0.4;
    await vi.waitFor(() =>
      expect(recorded(state)).toMatchObject({ step: "copying", fraction: 0.4 }),
    );
    // Offered with what the archive will be sealed with; nothing paused, and the apps say so.
    expect(account.copies.at(-1)).toMatchObject({
      archiveId: recorded(state).archiveId,
      dataKey: recorded(state).dataKey,
    });
    expect(steps).toEqual(["unseal:trf_1"]);
    expect(state.row!.sealedAt).toBeNull();
    expect(offeredMoveCopies(state.row, "trf_1")).toMatchObject({
      transferId: "trf_1",
      seal: null,
    });
    expect(offeredMoveCopies(state.row, "trf_2")).toBeNull();
    const status = mainComputerStatus(await state.read());
    expect(status).toMatchObject({
      state: "ok",
      change: { step: "backing-up", fraction: 0.4, whileWorking: true },
    });

    copies.caughtUp = true;
    await change.idle();
    expect(steps).toEqual(["unseal:trf_1", "seal:trf_1", "write what is left"]);
    expect(account.transfer?.state).toBe("ready");
    expect(account.transfers.at(-1)?.archive?.dataKey).toBe(account.copies[0]!.dataKey);
    expect(offeredMoveCopies(state.row, "trf_1")?.seal).toBe(state.row!.sealedAt!.toISOString());
  });

  it("says how long the files take only while that is measured, and forgets it at the pause", async () => {
    const copies = fakeCopies();
    copies.done = "always";
    const { change, state, advance } = await harness({ copies });
    const said = async () => mainComputerStatus(await state.read())?.change;
    await change.start(cloud);
    for (let second = 1; second <= 120; second += 1) {
      advance(1_000);
      copies.confirmed = { held: second * 10_000_000, total: 12_000_000_000 };
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    }
    // 1.2 of 12 GB are there after two minutes.
    await vi.waitFor(async () => expect(await said()).toMatchObject({ minutesLeft: 20 }));
    // Asleep for an hour: nothing before it says anything.
    advance(3_600_000);
    await vi.waitFor(async () => expect(await said()).not.toHaveProperty("minutesLeft"));
    copies.caughtUp = true;
    await vi.waitFor(async () =>
      expect(mainComputerStatus(await state.read())).toMatchObject({ state: "moving" }),
    );
    expect(await said()).not.toHaveProperty("minutesLeft");
  });

  describe("files that go ahead", () => {
    const purchase = { computerId: "cc_1", name: "Cloud Computer", copyAhead: true as const };
    const offered = (state: MemoryMainComputerState) =>
      mainComputerStatus(state.row)!.waitingCloudComputer;
    it("only prepares on the Account's purchase signal and remembers Stop through a restart", async () => {
      const copies = fakeCopies();
      const { change, state, steps, account, ports } = await harness({ copies });
      const waiting = { computerId: "cc_1", name: "Cloud Computer" };
      await change.offer(waiting);
      await change.idle();
      expect(account.calls).toEqual([]);
      await change.offer(purchase);
      await vi.waitFor(() => expect(recorded(state)).toMatchObject({ ahead: "copying" }));
      await change.offer(purchase);
      await change.cancel(shown(state));
      await change.idle();
      const restarted = new MainComputerChange(ports);
      await restarted.offer(purchase);
      await restarted.idle();
      expect(state.row!.change).toBeNull();
      expect(account.transfers).toHaveLength(1);
      expect(steps).not.toContain("seal:trf_1");
    });

    it("a waiting computer is an invitation, never permission to send files", async () => {
      const { change, state, account } = await harness({ copies: fakeCopies() });
      await change.resume();
      await change.idle();
      expect(offered(state)).toEqual({ computerId: "cc_1", notNow: false });
      expect(account.calls).toEqual([]);
      expect(state.row!.change).toBeNull();
      await change.notNow("cc_1");
      await change.offer(purchase);
      await change.idle();
      expect(account.calls).toEqual([]);
    });

    it("does not keep asking after the Account refused the automatic copy", async () => {
      const { change, state, account } = await harness({ copies: fakeCopies() });
      const begin = vi
        .spyOn(account, "beginTransfer")
        .mockRejectedValue(
          new AccountRequestError({ request: "Transfer begin returned HTTP 409", status: 409 }),
        );
      await change.offer(purchase);
      await change.idle({ attempts: 1 });
      expect(state.row!.change).toBeNull();
      await change.offer(purchase);
      await change.idle({ attempts: 1 });
      expect(begin).toHaveBeenCalledTimes(1);
    });

    it("Stop ends even a finished copy, but never the move it became or a later one", async () => {
      const { change, state, account, removed, advance } = await copiedAhead();
      const copying = shown(state);
      expect((await change.cancel(copying)).waitingCloudComputer).not.toHaveProperty("copied");
      await change.idle();
      expect(account.transfer?.state).toBe("cancelled");
      expect(removed).toEqual(["trf_1"]);
      await state.recordWaitingCloudComputer("cc_1");
      await change.resume();
      await change.idle();
      expect(account.transfers).toHaveLength(1);
      advance(1);
      await change.start(cloud);
      await expect(change.cancel(copying)).rejects.toMatchObject({ code: "conflict" });
      await change.idle();
      expect(account.transfer?.state).toBe("ready");

      const pressed = await copiedAhead();
      const ahead = shown(pressed.state);
      pressed.advance(1);
      await pressed.change.start(cloud);
      await expect(pressed.change.cancel(ahead)).rejects.toMatchObject({ code: "conflict" });
      await pressed.change.idle();
      expect(pressed.account.transfer).toMatchObject({ transferId: "trf_1", state: "ready" });
    });

    it("leaves the copying alone when a move elsewhere can't start", async () => {
      const { change, state, account, ports } = await copiedAhead();
      const resolveTarget = ports.resolveTarget;
      Object.assign(ports, {
        resolveTarget: async () => requireReadyMoveDevice([], mac.deviceId, true),
      });
      await expect(change.start(mac)).rejects.toMatchObject({ code: "conflict" });
      await change.idle();
      expect(offered(state)).toMatchObject({ computerId: "cc_1", notNow: false, copied: 1 });
      expect(state.row!.declinedCloudComputerIds).toEqual([]);
      expect(account.transfer).toMatchObject({ transferId: "trf_1", state: "preparing" });
      Object.assign(ports, { resolveTarget });
      await change.start(mac);
      expect(recorded(state)).toMatchObject({ target: { kind: "device" } });
    });

    /** A Cloud Computer is ready, and everything there is has reached it. */
    async function copiedAhead() {
      const copies = fakeCopies();
      copies.done = "always";
      const made = await harness({ copies });
      await made.state.recordWaitingCloudComputer("cc_1");
      await made.change.offer(purchase);
      // The Account names no waiting computer while a transfer is open.
      await made.state.recordWaitingCloudComputer(null);
      copies.fraction = 0.4;
      await vi.waitFor(() => expect(offered(made.state)?.copied).toBe(0.4));
      copies.caughtUp = true;
      await made.change.idle();
      return { ...made, copies };
    }

    it("copies while everybody works, then rests until the person starts the move", async () => {
      const { change, state, account, steps, copies } = await copiedAhead();
      // To a Home from before this it is a move that waits, never one to go on with.
      expect(recorded(state).step).toBe("waiting");
      expect(mainComputerStatus(state.row)).toMatchObject({
        state: "ok",
        change: null,
        target: null,
        waitingCloudComputer: { computerId: "cc_1", notNow: false, copied: 1 },
      });
      expect(account.copies.map(({ resting }) => resting)).toEqual([undefined, true]);
      expect(offeredMoveCopies(state.row, "trf_1")).toBeNull();
      expect(steps).toEqual(["unseal:trf_1"]);
      // Neither a restart nor the next word of the Account starts anything.
      await change.resume();
      await change.idle();
      expect(steps).toEqual(["unseal:trf_1"]);
      expect(account.transfers).toHaveLength(1);

      // What changed since goes first, while everybody still works.
      copies.caughtUp = false;
      const begun = vi.spyOn(copies, "begin");
      expect((await change.start(cloud, "press")).change).toMatchObject({
        whileWorking: true,
      });
      await vi.waitFor(() => expect(begun).toHaveBeenCalled());
      expect(account.copies.at(-1)!.resting).toBeUndefined();
      expect(offeredMoveCopies(state.row, "trf_1")).not.toBeNull();
      expect(state.row!.sealedAt).toBeNull();
      copies.caughtUp = true;
      await change.idle();
      expect(steps.slice(-2)).toEqual(["seal:trf_1", "write what is left"]);
      expect(account.transfer?.state).toBe("ready");
      expect(account.transfers).toHaveLength(1);
    });

    it("Switch after Stop starts a move on the same computer", async () => {
      const { change, account, state } = await copiedAhead();
      await change.cancel(shown(state));
      await change.idle();
      await change.start(cloud, "switch");
      await change.idle();
      expect(account.transfers).toHaveLength(2);
      expect(account.transfer?.state).toBe("ready");
    });

    it("becomes the move at once when the person doesn't wait for the copy", async () => {
      const copies = fakeCopies();
      copies.done = "always";
      const { change, state, account, steps } = await harness({ copies });
      await change.offer(purchase);
      await vi.waitFor(() => expect(recorded(state)).toMatchObject({ ahead: "copying" }));
      await change.start(cloud);
      copies.caughtUp = true;
      await change.idle();
      expect(steps.slice(-2)).toEqual(["seal:trf_1", "write what is left"]);
      expect(account.copies.some(({ resting }) => resting)).toBe(false);
      expect(account.transfers).toHaveLength(1);
    });

    it("Not now dismisses the notice, Stop ends the copy until a new press", async () => {
      const kept = await copiedAhead();
      await kept.change.notNow("cc_1");
      await kept.change.idle();
      expect(offered(kept.state)).toEqual({ computerId: "cc_1", notNow: true, copied: 1 });
      expect(kept.account.transfer?.state).toBe("preparing");

      const { change, state, account } = await harness({ copies: fakeCopies() });
      await change.offer(purchase);
      await vi.waitFor(() => expect(recorded(state)).toMatchObject({ ahead: "copying" }));
      await change.cancel(shown(state));
      await change.idle();
      expect(account.transfer?.state).toBe("cancelled");
      expect(state.row!.change).toBeNull();
      await state.recordWaitingCloudComputer("cc_1");
      await change.offer(purchase);
      expect(offered(state)).toMatchObject({
        computerId: "cc_1",
        notNow: true,
      });
      expect(account.transfers).toHaveLength(1);
    });

    it("never falls back to a full move if a restarted Home cannot copy ahead", async () => {
      const { state, change, account, steps } = await harness({ seal: async () => change.close() });
      await state.writeChange({
        step: "waiting",
        ahead: "beginning",
        target: cloud,
        transferId: null,
        fraction: 0,
      });
      await change.resume();
      await change.idle();
      expect(steps).not.toContain("seal:trf_1");
      expect(state.row!.sealedAt).toBeNull();
      expect(account.transfer?.state).not.toBe("ready");
      expect(state.row!.change).toBeNull();
    });

    it("lets the other computer sleep on battery or a costly network, even across a restart", async () => {
      let hold: "battery" | "network" | null = "battery";
      const copies = fakeCopies();
      const { state, account, ports } = await harness({ copies });
      const start = () => new MainComputerChange({ ...ports, copyPause: async () => hold });
      const first = start();
      await first.offer(purchase);
      try {
        await vi.waitFor(() => expect(offered(state)?.waitingFor).toBe("battery"));
        expect(account.copies.every((copy) => copy.resting)).toBe(true);
        expect(offeredMoveCopies(state.row, "trf_1")).toBeNull();
        hold = null;
        await vi.waitFor(() => expect(offeredMoveCopies(state.row, "trf_1")).not.toBeNull());
        copies.fraction = 0.35;
        await vi.waitFor(() => expect(offered(state)?.copied).toBe(0.35));
        hold = "network";
        await vi.waitFor(() =>
          expect(offered(state)).toMatchObject({ waitingFor: "network", copied: 0.35 }),
        );
        expect(account.copies.at(-1)?.resting).toBe(true);
      } finally {
        first.close();
        await first.idle();
      }
      const second = start();
      try {
        await second.resume();
        await new Promise((resolve) => setImmediate(resolve));
        expect(offeredMoveCopies(state.row, "trf_1")).toBeNull();
        expect(state.row!.sealedAt).toBeNull();
        hold = null;
        copies.caughtUp = true;
        await second.idle();
        expect(offered(state)).toMatchObject({ copied: 1 });
        expect(account.transfers).toHaveLength(1);
        expect(account.copies.at(-1)?.resting).toBe(true);
        hold = "battery";
        copies.done = "always";
        await second.start(cloud);
        await second.idle();
        expect(account.transfer?.state).toBe("ready");
      } finally {
        second.close();
      }
    });

    it("ends preparation if an earlier Account cannot let the receiving computer rest", async () => {
      const copies = fakeCopies();
      copies.caughtUp = true;
      copies.done = "always";
      const account = new FakeMainComputerAccount();
      const offer = account.offerTransferCopy.bind(account);
      account.offerTransferCopy = async (transferId, request) => {
        if (request.resting)
          throw new AccountRequestError({ request: "Copy returned HTTP 400", status: 400 });
        await offer(transferId, request);
      };
      const { change, state } = await harness({ copies, account });
      await change.offer(purchase);
      await change.idle();
      expect(account.transfer?.state).toBe("cancelled");
      expect(offered(state)?.copied).toBeUndefined();
      expect(state.row!.sealedAt).toBeNull();
      await change.start(cloud);
      await change.idle();
      expect(account.transfer?.state).toBe("ready");
      expect(account.transfers).toHaveLength(2);
    });

    it("gives way to a move to another computer", async () => {
      const { change, state, account } = await copiedAhead();
      await change.start(mac);
      await vi.waitFor(() => expect(account.transfers).toHaveLength(2));
      expect(account.calls).toContain("transfer.cancel");
      expect(recorded(state)).toMatchObject({ target: { kind: "device" } });
      expect(state.row!.change).not.toHaveProperty("ahead");
    });

    it.each(["the press", "the copy"])(
      "never moves to the Cloud Computer when another was chosen, with %s first by a hair",
      async (first) => {
        const { change, state, account } = await harness({ copies: fakeCopies() });
        const both = [() => change.start(mac), () => change.offer(purchase)];
        if (first === "the copy") both.reverse();
        await Promise.all(
          both.map((begin) =>
            begin().catch((error: unknown) => expect(error).toMatchObject({ code: "conflict" })),
          ),
        );
        await vi.waitFor(() => expect(recorded(state).step).toBe("copying"));
        expect(recorded(state)).toMatchObject({ target: { kind: "device" } });
        expect(account.transfer).toMatchObject({ state: "preparing", target: { kind: "device" } });
      },
    );

    it("asks to try again when the copy can't be ended for a move elsewhere, and then moves", async () => {
      const { change, state, account } = await copiedAhead();
      account.reachable = false;
      await expect(change.start(mac)).rejects.toMatchObject({ retryable: true });
      expect(state.row!.sealedAt).toBeNull();
      account.reachable = true;
      await change.start(mac);
      expect(recorded(state)).toMatchObject({ target: { kind: "device" } });
    });

    it("moves on a press right after Stop, once the copy that was stopped has ended", async () => {
      const copies = fakeCopies();
      copies.done = "always";
      const { change, state, account } = await harness({ copies });
      await change.offer(purchase);
      await vi.waitFor(() => expect(recorded(state)).toMatchObject({ ahead: "copying" }));
      copies.caughtUp = true;
      await Promise.all([change.cancel(shown(state)), change.start(cloud)]);
      await change.idle();
      expect(account.transfers).toHaveLength(2);
      expect(account.transfer).toMatchObject({ transferId: "trf_2", state: "ready" });
    });

    it.each([true, false])(
      "accepts only one destination during a copy (Mac first %s)",
      async (macFirst) => {
        const { change, state, account } = await copiedAhead();
        const targets = macFirst ? [mac, cloud] : [cloud, mac];
        const results = await Promise.allSettled(
          targets.map((target) => change.start(target, target.kind)),
        );
        await change.idle();
        expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
        const chosen = targets[results.findIndex((result) => result.status === "fulfilled")];
        expect(state.row!.change).toMatchObject({ target: chosen });
        expect(account.transfer).toMatchObject({ target: chosen, state: "ready" });
      },
    );

    it("ends only the switch that was to end, however late somebody's turn comes", async () => {
      const { change, state, account } = await harness({ copies: fakeCopies() });
      // Pressed while the Account is away: nobody knows yet what it calls the switch.
      account.reachable = false;
      await change.start(cloud);
      await change.idle({ attempts: 1 });
      const begin = account.beginTransfer.bind(account);
      const late = Promise.withResolvers<void>();
      let asked = 0;
      account.beginTransfer = async (request) => {
        // The second that asks for its name to end it is held up on the way.
        if (state.row!.change?.step === "cancelling" && ++asked === 2) await late.promise;
        return begin(request);
      };
      account.reachable = true;
      // Stop, and a device that is taken away meanwhile: both want it ended.
      await change.cancel();
      const narrowing = change.stopForNarrowing();
      await vi.waitFor(() => expect(state.row!.change).toBeNull());
      await change.start(cloud);
      await vi.waitFor(() => expect(recorded(state).step).toBe("copying"));
      late.resolve();
      await narrowing;
      expect(account.transfer?.state).toBe("preparing");
      expect(recorded(state).step).toBe("copying");
      change.close();
    });

    it("ends a move nobody here knows, as after a restore, or it would keep every other out", async () => {
      const begin = async (made: Awaited<ReturnType<typeof harness>>) => {
        await made.account.beginTransfer({
          deploymentId,
          hostInstanceId,
          epoch: 1,
          target: cloud,
          archive: "source",
        });
        return made.account.transfer!;
      };
      const restored = await harness({ copies: fakeCopies() });
      restored.change.onTransfer(await begin(restored), new Date("2026-12-07T12:00:00.000Z"));
      await restored.change.idle();
      expect(restored.account.transfer?.state).toBe("cancelled");
      // The next answer names the Cloud Computer again.
      expect(restored.renewals()).toBe(1);

      // Not one whose archive is written: the other computer may be taking over.
      const ready = await harness({ copies: fakeCopies() });
      ready.change.onTransfer(
        { ...(await begin(ready)), state: "ready" },
        new Date("2026-12-07T12:00:00.000Z"),
      );
      await ready.change.idle();
      expect(ready.account.calls).not.toContain("transfer.cancel");
      // Nor this Home's own.
      const { change, account } = await copiedAhead();
      change.onTransfer(account.transfer, new Date("2026-12-07T12:00:00.000Z"));
      await change.idle();
      expect(account.calls).not.toContain("transfer.cancel");
    });

    it("ends a failed copy without a word nobody waits for, and one that ran out", async () => {
      const failing = fakeCopies();
      failing.reach = async () => false;
      const failed = await harness({ copies: failing });
      await failed.change.offer(purchase);
      await failed.change.idle();
      expect(failed.state.row!.change).toBeNull();
      expect(failed.state.row!.stayed).toBeNull();
      await failed.change.offer(purchase);
      expect(failed.account.transfers).toHaveLength(1);

      const { change, state, advance } = await copiedAhead();
      advance(60_000);
      change.onTransfer(null, new Date("2026-12-07T12:01:00.000Z"));
      await change.idle();
      expect(state.row!.change).toBeNull();
      expect(state.row!.declinedCloudComputerIds).toEqual(["cc_1"]);
    });
  });

  it("tells the Account nothing is ready until the last of the files is in place", async () => {
    const copies = fakeCopies();
    copies.caughtUp = true;
    const { change, state, account } = await harness({ copies });
    await change.start(cloud);
    await vi.waitFor(() => expect(recorded(state).step).toBe("backing-up"));
    expect(account.calls).not.toContain("transfer.archive");
    copies.done = state.row!.sealedAt!.toISOString();
    await change.idle();
    expect(account.transfer?.state).toBe("ready");
  });

  it("gives everybody their Opensteer back when the last files take too long, and tries again", async () => {
    const copies = fakeCopies();
    copies.caughtUp = true;
    const { change, state, steps, advance } = await harness({ copies });
    await change.start(cloud);
    await vi.waitFor(() => expect(recorded(state).step).toBe("backing-up"));
    copies.caughtUp = false;
    advance(5 * 60_000 + 1);
    await vi.waitFor(() => expect(recorded(state).step).toBe("copying"));
    await vi.waitFor(() => expect(state.row!.sealedAt).toBeNull());
    expect(steps).toEqual(["unseal:trf_1", "seal:trf_1", "write what is left", "unseal:trf_1"]);
    // The same key all along, so what has arrived stays good.
    copies.done = "always";
    copies.caughtUp = true;
    await change.idle();
    expect(recorded(state).step).toBe("waiting");
  });

  it("ends the pause the moment the last files take too long, however long the database still takes", async () => {
    const copies = fakeCopies();
    copies.caughtUp = true;
    const errors: unknown[] = [];
    // A dump that would go on for hours: it ends only when it is told to.
    const ended = vi.fn();
    const { change, state, ports, advance } = await harness({
      copies,
      write: (signal) =>
        new Promise((_resolve, reject) =>
          signal!.addEventListener("abort", () => {
            ended();
            reject(signal!.reason as Error);
          }),
        ),
    });
    Object.assign(ports, { onError: (error: unknown) => errors.push(error) });
    await change.start(cloud);
    for (let pause = 1; pause <= 6; pause += 1) {
      copies.caughtUp = true;
      await vi.waitFor(() => expect(recorded(state).step).toBe("backing-up"));
      copies.caughtUp = false;
      advance(5 * 60_000 + 1);
      await vi.waitFor(() => expect(recorded(state).step).toBe("copying"));
      expect(ended).toHaveBeenCalledTimes(pause);
      await vi.waitFor(() => expect(state.row!.sealedAt).toBeNull());
    }
    // Not a failure: more of them than an archive may fail to be written end nothing.
    expect(errors).toEqual([]);
    expect(state.row!.change).toMatchObject({ step: "copying", writeAttempts: 0 });
    change.close();
  });

  it("pauses nobody again until a target that went silent has asked and everything was looked over", async () => {
    const progress = { caughtUp: true, completed: null, sentBytes: 1, totalBytes: 1, looks: 1 };
    const sources = { host: { ...progress }, "agent-home": { ...progress } };
    const copies = new MoveCopies({
      open: async (_offer, name) => ({
        progress: sources[name],
        next: async () => ({ kind: "unchanged" }),
        close: async () => undefined,
      }),
      reach: async () => true,
      agentHome: async () => "/Users/me/Opensteer",
      migrations: ["0001_first"],
    });
    const { change, state, steps, advance } = await harness({ copies });
    const ask = (name: "host" | "agent-home") =>
      copies.next(offeredMoveCopies(state.row, "trf_1")!, name, { part: 0, chain: "0".repeat(64) });
    const seals = () => steps.filter((step) => step === "seal:trf_1").length;
    /** Long enough for the move to look many times. */
    const meanwhile = async () => {
      for (let turn = 0; turn < 50; turn += 1) await new Promise((next) => setImmediate(next));
    };
    await change.start(cloud);
    await vi.waitFor(() => expect(recorded(state).step).toBe("copying"));
    const asks = copies.asks("host");
    await Promise.all([ask("host"), ask("agent-home")]);
    expect([copies.asks("host"), copies.asks("agent-home")]).toEqual([asks + 1, asks + 1]);
    await vi.waitFor(() => expect(seals()).toBe(1));

    // Both lines drop now: neither asks under the seal, and the pause ends.
    advance(5 * 60_000 + 1);
    await vi.waitFor(() => expect(recorded(state).step).toBe("copying"));
    await meanwhile();
    expect(seals()).toBe(1);
    // One is back; its files were not looked over since, and the other is still away.
    await ask("host");
    await meanwhile();
    expect(seals()).toBe(1);
    sources.host.looks = 2;
    await ask("agent-home");
    await meanwhile();
    expect(seals()).toBe(1);
    sources["agent-home"].looks = 2;
    await vi.waitFor(() => expect(seals()).toBe(2));
    change.close();
  });

  it("ends when a target is gone after a pause that took too long", async () => {
    const copies = fakeCopies();
    copies.caughtUp = true;
    const { change, state, steps, advance } = await harness({ copies });
    await change.start(cloud);
    await vi.waitFor(() => expect(recorded(state).step).toBe("backing-up"));
    Object.assign(copies, { caughtUp: false, asked: false });
    advance(5 * 60_000 + 1);
    await vi.waitFor(() => expect(recorded(state).step).toBe("copying"));
    const seals = () => steps.filter((step) => step === "seal:trf_1").length;
    const before = seals();
    await vi.waitFor(() => {
      advance(60_000);
      expect(state.row!.change).toBeNull();
    });
    // Nobody waits a second time.
    expect(seals()).toBe(before);
    expect(state.row!.sealedAt).toBeNull();
  });

  it("unseals first when it stopped on the way back to work", async () => {
    const copies = fakeCopies();
    const first = await harness({ copies });
    await first.change.start(cloud);
    await vi.waitFor(() => expect(recorded(first.state).step).toBe("copying"));
    first.change.close();
    await first.state.seal({ transferId: "trf_1", at: new Date() });
    const again = await harness({ copies, state: first.state, account: first.account });
    await again.change.resume();
    await vi.waitFor(() => expect(first.state.row!.sealedAt).toBeNull());
    expect(recorded(first.state).step).toBe("copying");
    again.change.close();
  });

  it("ends, and nobody ever paused, when a Cloud Computer never asks for a copy", async () => {
    const copies = { ...fakeCopies(), asked: false };
    const { change, state, steps, advance } = await harness({ copies });
    await change.start(cloud);
    await vi.waitFor(() => expect(recorded(state).step).toBe("copying"));
    advance(15 * 60_000 + 1);
    await vi.waitFor(() => expect(state.row!.change).toBeNull());
    expect(steps).not.toContain("seal:trf_1");
    expect(steps.some((step) => step.startsWith("write"))).toBe(false);
    // Nobody knows why: nothing is said of its version.
    const { stayed } = mainComputerStatus(await state.read())!;
    expect(stayed).toEqual({ reason: "write-failed", at: expect.any(String) });
  });

  it("ends at once, and nobody ever paused, when the other Opensteer is too old for this one's data", async () => {
    const copies = { ...fakeCopies(), caughtUp: true, tooOld: (id: string) => id === "trf_1" };
    const { change, state, steps, account } = await harness({ copies });
    await change.start(cloud);
    await vi.waitFor(() => expect(state.row!.change).toBeNull());
    expect(steps).not.toContain("seal:trf_1");
    expect(steps.some((step) => step.startsWith("write"))).toBe(false);
    expect(account.transfer?.state).toBe("cancelled");
    const { stayed } = mainComputerStatus(await state.read())!;
    expect(stayed).toMatchObject({ reason: "write-failed", cloudComputerIsOlder: true });
  });

  it("keeps what a Cloud Computer has when this computer started again and the other is late", async () => {
    let looks = 0;
    const copies = {
      ...fakeCopies(),
      asked: false,
      get caughtUp() {
        looks += 1;
        return false;
      },
    };
    const first = await harness({ copies: { ...fakeCopies(), fraction: 0.4 } });
    await first.change.start(cloud);
    await vi.waitFor(() => expect(recorded(first.state).fraction).toBe(0.4));
    first.change.close();
    const again = await harness({ copies, state: first.state, account: first.account });
    await again.change.resume();
    await vi.waitFor(() => expect(looks).toBeGreaterThan(0));
    again.advance(24 * 60 * 60_000);
    const before = looks;
    await vi.waitFor(() => expect(looks).toBeGreaterThan(before + 2));
    expect(recorded(first.state)).toMatchObject({ step: "copying", fraction: 0.4 });
    again.change.close();
  });

  it("says that the other Mac waits for its person, until it asks for the first file", async () => {
    const copies = { ...fakeCopies(), asked: false };
    const { change, state, advance } = await harness({ copies });
    const said = async () => mainComputerStatus(await state.read())?.change;
    await change.start(mac);
    await vi.waitFor(async () => expect(await said()).toMatchObject({ step: "backing-up" }));
    expect(await said()).not.toHaveProperty("waitsForTarget");
    advance(10_001);
    await vi.waitFor(async () => expect(await said()).toMatchObject({ waitsForTarget: true }));
    copies.asked = true;
    await vi.waitFor(async () => expect(await said()).not.toHaveProperty("waitsForTarget"));
    change.close();
  });

  it("says so again of one that asked and then went silent, until it asks for more", async () => {
    const copies = fakeCopies();
    const { change, state, advance } = await harness({ copies });
    const said = async () => mainComputerStatus(await state.read())?.change;
    await change.start(mac);
    copies.fraction = 0.4;
    await vi.waitFor(() => expect(recorded(state).fraction).toBe(0.4));
    // One part of the files may take minutes on a slow line.
    advance(15 * 60_000);
    copies.fraction = 0.5;
    await vi.waitFor(() => expect(recorded(state).fraction).toBe(0.5));
    expect(await said()).not.toHaveProperty("waitsForTarget");
    advance(1);
    await vi.waitFor(async () => expect(await said()).toMatchObject({ waitsForTarget: true }));
    // Only one of its two files goes on: the other still waits.
    copies.heard.host += 1;
    copies.fraction = 0.6;
    await vi.waitFor(() => expect(recorded(state).fraction).toBe(0.6));
    expect(await said()).toMatchObject({ waitsForTarget: true });
    copies.heard["agent-home"] += 1;
    await vi.waitFor(async () => expect(await said()).not.toHaveProperty("waitsForTarget"));
    change.close();
  });

  it.each([mac, cloud])(
    "ends, and nobody ever paused, when a $kind that had asked is silent for a day",
    async (target) => {
      const copies = fakeCopies();
      const { change, state, account, steps, advance } = await harness({ copies });
      await change.start(target);
      copies.fraction = 0.4;
      await vi.waitFor(() => expect(recorded(state).fraction).toBe(0.4));
      // It was heard just before the day was over: the day begins again.
      advance(24 * 60 * 60_000 - 1);
      copies.heard = { host: 2, "agent-home": 2 };
      copies.fraction = 0.5;
      await vi.waitFor(() => expect(recorded(state).fraction).toBe(0.5));
      advance(24 * 60 * 60_000);
      // One receiver that goes on asking doesn't speak for the other.
      copies.heard.host += 1;
      copies.fraction = 0.6;
      await vi.waitFor(() => expect(recorded(state).fraction).toBe(0.6));
      expect(state.row!.change).not.toBeNull();
      advance(1);
      await change.idle();
      expect(state.row!.change).toBeNull();
      expect(account.transfer?.state).toBe("cancelled");
      expect(steps.filter((step) => step.startsWith("seal"))).toEqual([]);
      expect(mainComputerStatus(state.row)?.stayed).toMatchObject({
        reason: "write-failed",
        targetSilent: true,
      });
    },
  );

  it("ends, and nobody ever paused, when somebody signs out on the other computer meanwhile", async () => {
    const copies = fakeCopies();
    let gone = false;
    const { change, state, account, steps } = await harness({ copies, targetGone: () => gone });
    await change.start(mac);
    copies.fraction = 0.4;
    await vi.waitFor(() => expect(recorded(state).fraction).toBe(0.4));
    // Signed in there again, it brings the rest. It is no device of this Opensteer all the same.
    gone = true;
    Object.assign(copies, { caughtUp: true, done: "always" });
    await change.idle();
    expect(state.row!.change).toBeNull();
    expect(account.transfer?.state).toBe("cancelled");
    expect(steps.filter((step) => step.startsWith("seal"))).toEqual([]);
    expect(mainComputerStatus(state.row)?.stayed).toMatchObject({
      reason: "write-failed",
      targetGone: true,
    });
  });

  it("lets everybody go on at once when the other computer went in the moment of the pause", async () => {
    const copies = fakeCopies();
    Object.assign(copies, { caughtUp: true, done: "always" });
    let gone = false;
    const { change, state, account, steps } = await harness({
      copies,
      targetGone: () => gone,
      seal: async () => {
        gone = true;
      },
    });
    await change.start(mac);
    await change.idle();
    expect(steps).toEqual(["unseal:trf_1", "seal:trf_1", "unseal:trf_1"]);
    expect(state.row!.sealedAt).toBeNull();
    expect(state.row!.change).toBeNull();
    expect(account.transfer?.state).toBe("cancelled");
    expect(mainComputerStatus(state.row)?.stayed).toMatchObject({ targetGone: true });
  });

  it("ends before anybody pauses when the other computer can't have two of the names, and says which", async () => {
    const paths = ["notes/a.md", "notes/A.md"] as const;
    for (const [same, sameName] of [
      [{ copy: "agent-home", paths }, paths],
      [{ copy: "agent-home", paths: null }, undefined],
      // Nobody can rename one of Opensteer's own.
      [{ copy: "host", paths }, undefined],
    ] as const) {
      const copies = fakeCopies();
      const { change, state, account, steps } = await harness({ copies });
      await change.start(mac);
      await vi.waitFor(() => expect(recorded(state).step).toBe("copying"));
      Object.assign(copies, { caughtUp: true, same });
      await change.idle();
      expect(steps.filter((step) => !step.startsWith("unseal"))).toEqual([]);
      expect(account.transfer?.state).toBe("cancelled");
      const { stayed } = mainComputerStatus(state.row)!;
      expect(stayed).toMatchObject({ reason: "write-failed" });
      expect(stayed!.sameName).toEqual(sameName);
    }
  });

  it("lets everybody go on at once when two such names came up in the pause", async () => {
    const copies = fakeCopies();
    copies.caughtUp = true;
    const { change, state, steps, advance } = await harness({ copies });
    await change.start(mac);
    await vi.waitFor(() => expect(recorded(state).step).toBe("backing-up"));
    advance(1);
    copies.same = { copy: "agent-home", paths: ["a", "A"] };
    await change.idle();
    expect(state.row).toMatchObject({ sealedAt: null, change: null });
    expect(steps.filter((step) => step.startsWith("seal"))).toHaveLength(1);
    expect(mainComputerStatus(state.row)?.stayed?.sameName).toEqual(["a", "A"]);
  });

  it("says no such thing of a Cloud Computer, which nobody signs in on, or of one that had asked", async () => {
    const copies = { ...fakeCopies(), asked: false };
    const cloudly = await harness({ copies });
    await cloudly.change.start(cloud);
    await vi.waitFor(() => expect(recorded(cloudly.state).step).toBe("copying"));
    const first = await harness({ copies: { ...fakeCopies(), fraction: 0.4 } });
    await first.change.start(mac);
    await vi.waitFor(() => expect(recorded(first.state).fraction).toBe(0.4));
    first.change.close();
    // This computer started again, and the other sleeps.
    const again = await harness({ copies, state: first.state, account: first.account });
    await again.change.resume();
    for (const one of [cloudly, again]) one.advance(60_000);
    for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    for (const one of [cloudly, again]) {
      expect(mainComputerStatus(await one.state.read())?.change).not.toHaveProperty(
        "waitsForTarget",
      );
      one.change.close();
    }
  });

  it("waits for a Mac whose person has yet to sign in there: nobody is kept from working", async () => {
    let [looks, caughtUp] = [0, false];
    const copies = {
      ...fakeCopies(),
      asked: false,
      get caughtUp() {
        looks += 1;
        return caughtUp;
      },
    };
    const { change, state, steps, advance } = await harness({ copies });
    await change.start(mac);
    await vi.waitFor(() => expect(recorded(state).step).toBe("copying"));
    expect(offeredMoveCopies(state.row, "trf_1")).toMatchObject({ seal: null });
    advance(24 * 60 * 60_000);
    const before = looks;
    await vi.waitFor(() => expect(looks).toBeGreaterThan(before + 2));
    expect(recorded(state).step).toBe("copying");
    expect(steps).toEqual(["unseal:trf_1"]);
    [caughtUp, copies.done] = [true, "always"];
    await change.idle();
    expect(steps).toEqual(["unseal:trf_1", "seal:trf_1", "write what is left"]);
  });

  it("ends, and nobody ever paused, when the files can't go first", async () => {
    const copies = fakeCopies();
    const refusing = new FakeMainComputerAccount();
    refusing.takesCopies = false;
    for (const { change, state, steps, account } of [
      await harness({ copies, account: refusing }),
      await harness({ copies: { ...copies, reach: async () => false } }),
    ]) {
      await change.start(cloud);
      await change.idle();
      expect(steps.filter((step) => !step.startsWith("unseal"))).toEqual([]);
      expect(account.calls).toContain("transfer.cancel");
      expect(state.row!.change).toBeNull();
      expect(mainComputerStatus(await state.read())?.stayed?.reason).toBe("write-failed");
    }
  });

  it("asks first whether the move is over when its copies are refused", async () => {
    const refusing = new FakeMainComputerAccount();
    refusing.takesCopies = false;
    const { ports, state } = await harness({ copies: fakeCopies(), account: refusing });
    const change: MainComputerChange = new MainComputerChange({
      ...ports,
      renewLease: async () => {
        change.onTransfer({ transferId: "trf_1", state: "cancelled" } as never, new Date());
      },
    });
    await change.start(cloud);
    await change.idle();
    // Stopped elsewhere, by a person: nothing failed here.
    expect(mainComputerStatus(await state.read())?.stayed).toBeUndefined();
    expect(state.row!.change).toBeNull();
  });

  it("lets everybody go on when something here never ends, and says what", async () => {
    const copies = fakeCopies();
    copies.caughtUp = true;
    const errors: unknown[] = [];
    let advance = (_ms: number) => {};
    const { ports, state, ...rest } = await harness({
      copies,
      seal: async () => {
        advance(60_000);
        throw new SealStillInFlight(["GET /* since yesterday"]);
      },
    });
    advance = rest.advance;
    const change = new MainComputerChange({ ...ports, onError: (error) => errors.push(error) });
    await change.start(cloud);
    await vi.waitFor(() => expect(state.row!.change).toBeNull());
    expect(rest.steps.filter((step) => step === "seal:trf_1").length).toBe(5);
    expect(rest.steps.at(-1)).toBe("unseal:trf_1");
    expect(state.row!.sealedAt).toBeNull();
    expect(mainComputerStatus(await state.read())?.stayed?.reason).toBe("write-failed");
    const ended = errors.at(-1) as Error;
    expect(((ended.cause as Error).cause as Error).message).toContain("GET /* since yesterday");
  });

  it("ends when the other computer doesn't take over in half an hour of standing still", async () => {
    const copies = fakeCopies();
    const { change, state, advance, account } = await harness({ copies });
    const open = { transferId: "trf_1", state: "ready" } as never;
    await change.start(mac);
    await vi.waitFor(() => expect(recorded(state).step).toBe("copying"));
    // Hours of copying before it count for nothing.
    advance(5 * 60 * 60_000);
    [copies.caughtUp, copies.done] = [true, "always"];
    await change.idle();
    expect(recorded(state).step).toBe("waiting");
    advance(29 * 60_000);
    change.onTransfer(open, new Date());
    await change.idle();
    expect(recorded(state).step).toBe("waiting");
    advance(2 * 60_000);
    change.onTransfer(open, new Date());
    await vi.waitFor(() => expect(state.row!.change).toBeNull());
    expect(account.calls).toContain("transfer.cancel");
    expect(state.row!.sealedAt).toBeNull();
    expect(mainComputerStatus(await state.read())?.stayed?.reason).toBe("write-failed");
  });

  it("hears a Stop that lands between reading what to do and doing it", async () => {
    const { change, state, account } = await harness({ copies: fakeCopies() });
    const read = state.read.bind(state);
    let stopping: Promise<unknown> | undefined;
    vi.spyOn(state, "read").mockImplementation(async () => {
      const row = await read();
      if (!stopping && (row?.change as { step?: string } | null)?.step === "copying") {
        // The person presses Stop, and it is written down, while this answer is on its way.
        stopping = change.cancel();
        await vi.waitFor(() => expect(recorded(state).step).toBe("cancelling"));
      }
      return row;
    });
    await change.start(cloud);
    await change.idle();
    await stopping;
    expect(state.row!.change).toBeNull();
    expect(account.transfer?.state).toBe("cancelled");
  });

  it("stops at once when the person stops it, with nothing to unseal", async () => {
    const copies = fakeCopies();
    const { change, state, removed } = await harness({ copies });
    await change.start(cloud);
    await vi.waitFor(() => expect(recorded(state).step).toBe("copying"));
    await change.cancel();
    await change.idle();
    expect(state.row!.change).toBeNull();
    expect(state.row!.sealedAt).toBeNull();
    expect(removed).toEqual(["trf_1"]);
  });
});

describe("MainComputerChange", () => {
  it("begins the transfer, seals, writes the quiesced archive here, tells the Account and waits", async () => {
    const { change, state, account, steps, writes, removed, renewals } = await harness();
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
    // The lease's answers say when the other computer took over: asked from now on.
    expect(renewals()).toBe(1);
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

  it("ends a move the person narrowed authority during, and starts none by itself", async () => {
    const { change, state, account, renewals } = await harness();
    await change.start({ kind: "cloud-computer", computerId: "cc_chosen" });
    await change.idle();
    const asked = renewals();
    await change.stopForNarrowing();
    await change.idle();
    expect(account.transfer?.state).toBe("cancelled");
    expect(state.row!.sealedTransferId).toBeNull();
    expect(state.row!.change).toBeNull();
    // They did not turn the Cloud Computer down: it is still offered.
    expect(state.row!.declinedCloudComputerIds).toEqual([]);
    expect(renewals()).toBe(asked + 1);
  });

  it("records the paused switch's destination signing out once removal commits", async () => {
    const { change, state } = await harness();
    await change.start(mac);
    await change.idle();
    const removed = await change.stopForNarrowing();
    expect(state.row!.sealedTransferId).toBeNull();
    expect(state.row!.stayed).toBeNull();
    removed?.([mac.deviceId]);
    await change.idle();
    expect(mainComputerStatus(state.row)?.stayed).toMatchObject({
      reason: "write-failed",
      targetGone: true,
    });
  });

  it("keeps a narrowing or another device leaving quiet", async () => {
    const { change, state } = await harness();
    await change.start(mac);
    await change.idle();
    const removed = await change.stopForNarrowing();
    removed?.(["dev_elsewhere" as DeviceId]);
    await change.idle();
    expect(state.row!.stayed).toBeNull();
  });

  it("keeps a switch the person already stopped quiet", async () => {
    const { change, state } = await harness();
    await change.start(mac);
    await change.idle();
    await change.cancel();
    const removed = await change.stopForNarrowing();
    removed?.([mac.deviceId]);
    await change.idle();
    expect(state.row!.stayed).toBeNull();
  });

  it("keeps a late sign-out separate from the next switch, even after Stop", async () => {
    const { change, state } = await harness();
    await change.start(mac);
    await change.idle();
    const removed = await change.stopForNarrowing();
    await change.start(mac);
    await change.idle();
    await change.cancel();
    await change.idle();
    removed?.([mac.deviceId]);
    await change.idle();
    expect(state.row!.stayed).toBeNull();
  });

  it("asks at once after a stopped move whether the Cloud Computer waits again", async () => {
    const cloud = await harness();
    await cloud.change.start({ kind: "cloud-computer", computerId: "cc_chosen" });
    await cloud.change.idle();
    const asked = cloud.renewals();
    await cloud.change.cancel();
    await cloud.change.idle();
    expect(cloud.state.row!.change).toBeNull();
    expect(cloud.renewals()).toBe(asked + 1);

    // Another Mac is offered from the devices, which this Home knows itself.
    const other = await harness();
    await other.change.start(mac);
    await other.change.idle();
    const before = other.renewals();
    await other.change.cancel();
    await other.change.idle();
    expect(other.renewals()).toBe(before);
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

  it("offers the Cloud Computer that is ready until the person moves or says Not now", async () => {
    const { change, state, account } = await harness();
    const offered = () => mainComputerStatus(state.row)!.waitingCloudComputer;
    expect(offered()).toBeUndefined();
    await state.recordWaitingCloudComputer("cc_bought");
    expect(offered()).toEqual({ computerId: "cc_bought", notNow: false });
    // Being ready starts nothing.
    await change.idle();
    expect(account.transfers).toEqual([]);
    expect(state.row!.change).toBeNull();

    expect((await change.notNow("cc_bought")).waitingCloudComputer).toEqual({
      computerId: "cc_bought",
      notNow: true,
    });
    // They can still move to it, and stopping that is another Not now.
    expect(
      (await change.start({ kind: "cloud-computer", computerId: "cc_bought" })).change,
    ).toEqual({ step: "preparing" });
    expect(offered()).toBeUndefined();
    await change.idle();
    expect(account.transfers).toHaveLength(1);
    await change.cancel();
    await change.idle();
    expect(offered()).toEqual({ computerId: "cc_bought", notNow: true });
    // Another one is another question.
    await state.recordWaitingCloudComputer("cc_other");
    expect(offered()).toEqual({ computerId: "cc_other", notNow: false });
  });

  it("Stop ends the switch it names, and never one that began after it", async () => {
    const { change, state, account, advance } = await harness();
    await change.start(mac);
    await change.idle();
    const first = shown(state);
    await change.cancel(first);
    await change.idle();
    advance(1_000);
    await change.start({ kind: "device", deviceId: "dev_third" as DeviceId });
    await change.idle();
    // Another window, or a phone, that still shows the first.
    await expect(change.cancel(first)).rejects.toMatchObject({ code: "conflict" });
    expect(account.transfer).toMatchObject({ transferId: "trf_2", state: "ready" });
    // An app from before this names none: it means what is there.
    await change.cancel();
    await change.idle();
    expect(account.transfer).toMatchObject({ transferId: "trf_2", state: "cancelled" });
  });

  it("answers the same press before checking a destination that went away", async () => {
    const { ports, account, state } = await harness();
    let status: MachineSummary["status"] = "online";
    const machines = () => [{ ...computer, id: mac.deviceId, status }];
    const change = new MainComputerChange({
      ...ports,
      resolveTarget: async (target) => {
        const resolved = await ports.resolveTarget(target);
        if (resolved.kind === "device") requireReadyMoveDevice(machines(), resolved.deviceId, true);
        return resolved;
      },
    });
    const press = () => change.start(mac, "press-1");
    await press();
    await change.idle();
    status = "offline";
    await expect(press()).rejects.toThrow("already moving");
    await change.cancel();
    await change.idle();
    await expect(press()).rejects.toThrow("has ended");
    expect(state.row!.change).toBeNull();
    expect(account.transfers).toHaveLength(1);
    await expect(change.start(mac, "press-2")).rejects.toMatchObject({ reason: "device-offline" });
    status = "online";
    await change.start(mac, "press-2");
    await change.idle();
    expect(account.transfers).toHaveLength(2);
  });

  it("goes on offering a Cloud Computer after a move to it was refused, cancelled there or failed", async () => {
    const refused = await harness();
    refused.account.beginTransfer = async () => {
      throw new AccountRequestError({
        request: "Transfer begin returned HTTP 409",
        status: 409,
      });
    };
    await refused.change.start({ kind: "cloud-computer", computerId: "cc_1" });
    await refused.change.idle({ attempts: 1 });
    expect(refused.state.row!.change).toBeNull();
    expect(refused.state.row!.declinedCloudComputerIds).toEqual([]);

    const cancelled = await harness();
    await cancelled.change.start({ kind: "cloud-computer", computerId: "cc_1" });
    await cancelled.change.idle();
    expect(cancelled.state.row!.sealedTransferId).toBe("trf_1");
    cancelled.advance(60_000);
    cancelled.change.onTransfer(null, new Date(Date.parse("2026-12-07T12:01:00.000Z")));
    await cancelled.change.idle();
    expect(cancelled.state.row!.sealedTransferId).toBeNull();
    expect(cancelled.state.row!.change).toBeNull();
    expect(cancelled.state.row!.declinedCloudComputerIds).toEqual([]);
  });

  it("cannot be triggered by an agent: only the person can move, put off or resume Opensteer", () => {
    const personOnly = [
      "mainComputer.change.start",
      "mainComputer.change.cancel",
      "mainComputer.change.notNow",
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
    await full.start({ kind: "cloud-computer", computerId: "cc_bought" });
    await full.idle();
    expect(writes).toHaveLength(1);
    expect(account.transfer?.state).toBe("cancelled");
    expect(steps.at(-1)).toBe("unseal:trf_1");
    expect(state.row!.sealedTransferId).toBeNull();
    expect(state.row!.change).toBeNull();
    // It is over, and the person reads why until another one starts.
    expect(mainComputerStatus(await state.read())).toMatchObject({
      change: null,
      stayed: { reason: "disk-full", at: expect.any(String) },
      target: null,
    });
    expect(removed).toEqual(["trf_1"]);
    expect(errors).toEqual([
      expect.objectContaining({
        code: "conflict",
        message: expect.stringMatching(/^This computer's disk is full/u),
      }),
    ]);
    expect(state.writes).toContain("change:cancelling");
    // Opensteer started again: nothing is tried by itself, and the sentence is still there.
    await change.resume();
    await change.idle();
    expect(account.calls.filter((call) => call === "transfer.begin")).toHaveLength(1);
    expect(mainComputerStatus(await state.read())?.stayed?.reason).toBe("disk-full");
    // There is room again: the same press as any other starts it, and the sentence is gone.
    await change.start(mac);
    expect(mainComputerStatus(await state.read())?.stayed).toBeUndefined();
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
    expect(mainComputerStatus(await state.read())?.stayed?.reason).toBe("write-failed");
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
      expect(mainComputerStatus(await state.read())?.stayed?.reason).toBe("archive-refused");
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
