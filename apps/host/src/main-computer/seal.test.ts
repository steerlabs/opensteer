import type { HomeWorkInFlight } from "@opensteer/database";
import type { RunId, ThreadId, UserId } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { MainComputerSeal, SealStillInFlight } from "./seal.js";
import { MemoryMainComputerState } from "./main-computer.test-support.js";

const run = {
  runId: "run_1" as RunId,
  threadId: "thr_1" as ThreadId,
  requestedBy: "usr_1" as UserId,
};

function harness(input: {
  readonly endsAfterPolls?: number;
  readonly endsOnStop?: boolean;
  readonly endsOnSettle?: boolean;
}) {
  const state = new MemoryMainComputerState();
  const steps: string[] = [];
  let now = 0;
  let polls = 0;
  let running = true;
  const seal = new MainComputerSeal({
    state: {
      seal: async (value) => {
        await state.ensure();
        steps.push("mark");
        await state.seal(value);
      },
      unseal: (transferId) => state.unseal(transferId),
    },
    inFlight: async (): Promise<HomeWorkInFlight> => {
      polls += 1;
      if (input.endsAfterPolls !== undefined && polls > input.endsAfterPolls) running = false;
      return {
        runs: running ? [run] : [],
        runningOccurrences: 0,
        dispatchedCommands: 0,
        openOperations: 0,
        activeDeliveries: 0,
      };
    },
    stopWork: () => {
      steps.push("stop-work");
    },
    stopRun: async (target, key) => {
      steps.push(`stop:${target.runId}:${key}`);
      if (input.endsOnStop) running = false;
    },
    settle: async () => {
      steps.push("settle");
      if (input.endsOnSettle) running = false;
    },
    wakeWork: () => steps.push("wake"),
    graceMs: 3_000,
    stopGraceMs: 3_000,
    pollMs: 1_000,
    sleep: async (ms) => {
      now += ms;
    },
    now: () => now,
  });
  return { seal, state, steps };
}

describe("MainComputerSeal", () => {
  it("keeps late work running during an automatic move and waits for confirmed cancellation to reopen", async () => {
    const { seal, state, steps } = harness({ endsOnStop: true });
    await expect(seal.seal("trf_1", undefined, "idle-only")).resolves.toBe("busy");
    expect(steps).toEqual(["mark"]);
    expect(state.row?.sealedTransferId).toBe("trf_1");
    await seal.unseal("trf_1");
    expect(steps).toEqual(["mark", "wake"]);
    expect(state.row?.sealedTransferId).toBeNull();
  });

  it("closes admission first and lets a Run that ends within the grace end on its own", async () => {
    const { seal, state, steps } = harness({ endsAfterPolls: 2 });
    await seal.seal("trf_1");
    expect(steps).toEqual(["mark", "stop-work"]);
    expect(state.row?.sealedTransferId).toBe("trf_1");
  });

  it("stops a Run that outlives the grace as the person's Stop does", async () => {
    const { seal, steps } = harness({ endsOnStop: true });
    await seal.seal("trf_1");
    expect(steps).toEqual(["mark", "stop-work", "stop:run_1:seal:trf_1:run_1"]);
  });

  it("settles what cannot be proven stopped as unknown, then confirms nothing is in flight", async () => {
    const { seal, steps } = harness({ endsOnSettle: true });
    await seal.seal("trf_1");
    expect(steps).toEqual(["mark", "stop-work", "stop:run_1:seal:trf_1:run_1", "settle"]);
  });

  it("stays sealed and says so when something is still in flight", async () => {
    const { seal, state } = harness({});
    await expect(seal.seal("trf_1")).rejects.toBeInstanceOf(SealStillInFlight);
    expect(state.row?.sealedTransferId).toBe("trf_1");
  });

  it("unseals only its own transfer and then restarts the loops", async () => {
    const { seal, state, steps } = harness({ endsAfterPolls: 0 });
    await seal.seal("trf_1");
    await seal.unseal("trf_other");
    expect(state.row?.sealedTransferId).toBe("trf_1");
    await seal.unseal("trf_1");
    expect(state.row?.sealedTransferId).toBeNull();
    expect(steps).toEqual(["mark", "stop-work", "wake"]);
  });

  it("stops waiting during grace immediately when cancelled", async () => {
    const state = new MemoryMainComputerState();
    const steps: string[] = [];
    const controller = new AbortController();
    const seal = new MainComputerSeal({
      state: {
        seal: async (value) => {
          await state.ensure();
          steps.push("mark");
          await state.seal(value);
        },
        unseal: (transferId) => state.unseal(transferId),
      },
      stopWork: () => {
        steps.push("stop-work");
      },
      inFlight: async () => ({
        runs: [run],
        runningOccurrences: 0,
        dispatchedCommands: 0,
        openOperations: 0,
        activeDeliveries: 0,
      }),
      stopRun: async () => {
        steps.push("stop");
      },
      settle: async () => {
        steps.push("settle");
      },
      wakeWork: () => steps.push("wake"),
      graceMs: 60_000,
      sleep: () =>
        new Promise(() => {
          controller.abort(new Error("cancelled"));
        }),
    });
    await expect(seal.seal("trf_1", controller.signal)).rejects.toThrow("cancelled");
    expect(steps).toEqual(["mark", "stop-work"]);
  });
});
