import type { HomeWorkInFlight } from "@opensteer/database";
import type { RunId, ThreadId, UserId } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { MainComputerSeal, SealStillInFlight } from "./seal.js";
import { MemoryMainComputerState } from "./main-computer.test-support.js";

const run = {
  runId: "run_1" as RunId,
  threadId: "thr_1" as ThreadId,
  requestedBy: "usr_1" as UserId,
  bindingGeneration: 1,
};

function harness(input: {
  readonly endsAfterPolls?: number;
  readonly endsOnStop?: boolean;
  readonly endsOnSettle?: boolean;
  /** The graces as the Home has them. */
  readonly ownGraces?: boolean;
}) {
  const state = new MemoryMainComputerState();
  const steps: string[] = [];
  let now = 0;
  let polls = 0;
  let running = true;
  let stoppedAt: number | null = null;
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
    stopRun: async (target, transferId) => {
      steps.push(`stop:${target.runId}:${transferId}`);
      stoppedAt = now;
      if (input.endsOnStop) running = false;
    },
    settle: async () => {
      steps.push("settle");
      if (input.endsOnSettle) running = false;
    },
    endAppSessions: async () => {
      steps.push("end-apps");
    },
    wakeWork: () => steps.push("wake"),
    ...(input.ownGraces ? {} : { graceMs: 3_000, stopGraceMs: 3_000 }),
    pollMs: 1_000,
    sleep: async (ms) => {
      now += ms;
    },
    now: () => now,
  });
  return { seal, state, steps, stoppedAt: () => stoppedAt };
}

describe("MainComputerSeal", () => {
  it("closes admission first and lets a Run that ends within the grace end on its own", async () => {
    const { seal, state, steps } = harness({ endsAfterPolls: 2 });
    await seal.seal("trf_1");
    expect(steps).toEqual(["mark", "stop-work", "end-apps"]);
    expect(state.row?.sealedTransferId).toBe("trf_1");
  });

  it("stops a Run that outlives the grace as the person's Stop does", async () => {
    const { seal, steps } = harness({ endsOnStop: true });
    await seal.seal("trf_1");
    expect(steps).toEqual(["mark", "stop-work", "stop:run_1:trf_1", "end-apps"]);
  });

  it("gives a Run ten seconds, for everybody waits for it", async () => {
    const { seal, stoppedAt } = harness({ endsOnStop: true, ownGraces: true });
    await seal.seal("trf_1");
    expect(stoppedAt()).toBe(10_000);
  });

  it("settles what cannot be proven stopped as unknown, then confirms nothing is in flight", async () => {
    const { seal, steps } = harness({ endsOnSettle: true });
    await seal.seal("trf_1");
    expect(steps).toEqual(["mark", "stop-work", "stop:run_1:trf_1", "settle", "end-apps"]);
  });

  it("stays sealed and says so when something is still in flight", async () => {
    const { seal, state, steps } = harness({});
    const refused = await seal.seal("trf_1").catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(SealStillInFlight);
    // The log names what holds it.
    expect((refused as SealStillInFlight).cause).toMatchObject({
      message: "Still under way: run run_1",
    });
    expect(steps).not.toContain("end-apps");
    expect(state.row?.sealedTransferId).toBe("trf_1");
  });

  it("unseals only its own transfer and then restarts the loops", async () => {
    const { seal, state, steps } = harness({ endsAfterPolls: 0 });
    await seal.seal("trf_1");
    await seal.unseal("trf_other");
    expect(state.row?.sealedTransferId).toBe("trf_1");
    await seal.unseal("trf_1");
    expect(state.row?.sealedTransferId).toBeNull();
    expect(steps).toEqual(["mark", "stop-work", "end-apps", "wake"]);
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

  it("waits for a sign-in that is being renewed, and is tried again while one goes on", async () => {
    const state = new MemoryMainComputerState();
    await state.ensure();
    let now = 0;
    let looks = 0;
    let endsAfter = 3;
    const ports = {
      state,
      inFlight: async () => ({
        runs: [],
        runningOccurrences: 0,
        dispatchedCommands: 0,
        openOperations: 0,
        activeDeliveries: 0,
      }),
      renewalsUnderWay: async () => {
        looks += 1;
        return looks > endsAfter ? 0 : 1;
      },
      stopRun: async () => undefined,
      settle: async () => undefined,
      wakeWork: () => undefined,
      graceMs: 3_000,
      stopGraceMs: 3_000,
      pollMs: 1_000,
      sleep: async (ms: number) => {
        now += ms;
      },
      now: () => now,
    };
    await new MainComputerSeal(ports).seal("trf_1");
    expect(looks).toBeGreaterThan(endsAfter);

    looks = 0;
    endsAfter = Number.POSITIVE_INFINITY;
    await expect(new MainComputerSeal(ports).seal("trf_1")).rejects.toMatchObject({
      name: "SealStillInFlight",
      retryable: true,
      cause: new Error("Still under way: 1 sign-in renewals"),
    });
  });
});
